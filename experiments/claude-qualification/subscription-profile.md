# Claude subscription qualification

> **Historical evidence.** The [current launch policy](../../docs/claude-compatibility.md) blocks the genuine procedures below, including bootstrap. A successful account diagnostic cannot authorize a prompt. The client can consume paid usage after a plan limit.

**Disposition, 5 December 2026.** Prefer the owner's native Claude subscription for the first authenticated synthetic trial. The current engine grants no agent access to real project knowledge. The bare launch and its negative qualification remain historical evidence.

## Native sign-in

Use a **dedicated persistent Claude configuration** for the first genuine-provider trial, with the owner signing in once through Claude's native subscription login. This most closely matches the disposable configuration used for the runtime checks. Sign-in changes the effective environment, so recheck it after login. Reusing the everyday profile in place is a separate candidate: repeat effective plugin, hook and source-marker checks on that configuration and verify that Connector's ordinary session registry, feeds and other sessions cannot receive or expose the synthetic task. Never modify an everyday profile to make an isolation test pass.

Claude Code 2.1.337 can use subscription sign-in in print mode. Bare mode skips the native login. On Windows the CLI selects its own credential store using `CLAUDE_CONFIG_DIR`. A fresh directory does not inherit the existing sign-in. Keeping a fresh session ID and scratch working directory while allowing the **unmodified Claude process** to use the owner's signed-in configuration avoids token export. It also means that the configuration is shared with other Claude sessions. The alternative is a dedicated persistent configuration signed in once by the owner through `claude auth login --claudeai`. A new task still gets a fresh process, relay reference and unit. The connector must never copy or parse login files. [Native authentication](https://code.claude.com/docs/en/authentication) · [Claude plan billing for print mode](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)

Use the native `auth status --json` from an empty scratch directory with the same allowlisted environment as the candidate and no provider overrides. Retain only whether it reports a first-party Claude subscription with no API key source. Native `doctor` distinguishes plan ineligibility for remote settings from an unsuccessful or pending fetch. Check machine-managed settings separately. Never persist the raw output or publish account identifiers. These checks establish the credential class and policy evidence available before prompting. They do not establish remaining plan allowance or overage settings. [Managed policy and diagnostics](https://code.claude.com/docs/en/server-managed-settings)

## Native trial with a scripted provider

For the local metadata check, the official CLI used the owner's existing configuration from an empty scratch workspace. Status, doctor and plugin inventory output was reduced to authentication and policy categories and counts. No raw account identifiers, login material or personal settings are included here. A separate empty configuration established the signed-out control.

Run `node experiments/claude-qualification/rollout-admission-check.mjs --subscription-profile` on the pinned Windows installation. All three runs start with an empty ledger, a disposable profile populated with synthetic customizations, a loopback model and a random fixture API token. Safe mode failed to produce the designated direct relay before the pre-prompt deadline. Restricted mode without bare mode did produce it. The trial keeps strict MCP configuration, the two memory tools, a fresh session, disabled transcript persistence and an explicit system prompt. It disables auto memory, prompt snapshots and fetched cloud connectors for the task, and configures the instruction-file plugin to load only managed instructions at startup. Managed policy keeps its normal precedence. [Instruction sources](https://code.claude.com/docs/en/memory) · [Connector settings](https://code.claude.com/docs/en/mcp)

The model saw only the two intended tools. It received no synthetic user instruction, project `CLAUDE.md` or standalone `AGENTS.md` marker. The configured project and user HTTP hooks received zero requests. A registered synthetic unit found the correct handle and retrieved the corresponding quote through the observed direct relay, consuming two debits. Without registration both binds were refused. After exit, the scanned disposable Claude config, home and temp directories contained neither the task prompt nor the quote. These observations apply to the trial configuration. A native login status check and a loopback tool result together do not prove an authenticated provider invocation.

## Costs and remaining gates

The source launcher still specifies bare mode, and the released engine does not instantiate it for memory. Move the verified non-bare launch settings into the candidate launcher and corroborate the subscription at native init, including the absence of an API-key source, before enabling it. The local fixture needs its own synthetic authentication. Its accepted plugin predicate also requires an empty effective skills list. A CLI update that activates the authoring skill requires requalification. An additional system event after init invalidates the measured configuration, so benign retries or compaction can end a task early.

Local admission now requires the observed builtin identities, their effective tool, skill, command and agent surface, the expected model and the single configured MCP server. It also requires an independent live direct-relay match and a task grant. The four builtins were present in the accepted synthetic read. Removing the verbs plugin changed the observed profile and blocked the synthetic read, despite the same two advertised tools. These results cover the pinned build and launch settings. [Component inventory and negative controls](bare-builtin-evidence.md)

Subscription-authenticated print usage draws on the owner's plan. For a zero-incremental-charge run, verify that paid usage credits are disabled for the applicable account; stop when the plan limit is reached. An isolated signed-in profile can use this same subscription. Separate API billing is only a fallback. [Usage credits](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans)

For a short Sonnet 4.6 API trial, an illustrative total of 20,000 input tokens and 2,000 output tokens costs **$0.09**, or **$0.15** if all input is charged at the one-hour cache-write rate. These are planning estimates. The successful three-request loopback arm transported about 11 KB of request JSON in total. Bytes and fixture token counters are not provider billing measurements. A paid fallback needs explicit owner confirmation and a verified dedicated Console workspace limit covering the entire trial, including retries and any already-incurred spend. Confirm that the provider permits the requested low ceiling, the key is confined to that workspace and the limit covers this traffic. A limit spanning a monthly reset would need a separate aggregate bound. Without a defensible ceiling, leave the paid trial unrun. Print mode's estimated per-run budget may overshoot, and memory read budgets account for disclosed data rather than provider charges. [Current model pricing](https://platform.claude.com/docs/en/models/sonnet-4-6/overview) · [Workspace limits](https://platform.claude.com/docs/en/manage-claude/workspaces) · [CLI budget semantics](https://code.claude.com/docs/en/cli-reference)

On 5 December 2026 one genuine-provider run at `e5759db` passed using a fresh session, the dedicated subscription profile and an isolated ledger. The runner matched native init, corroborated the direct relay and received the exact generated quote after two read debits. After teardown the ledger had zero active read units. No paid API fallback ran. The grant came from the fixture. Agent access to real collections still requires qualification of the owner-controlled launch and grant path, independent review and separate owner approval. [Recorded runtime result](https://github.com/nightwindtilldawn/agent-connector/pull/83#issuecomment-7444684678)

## Opt-in genuine smoke command

After the owner signs into the dedicated `%LOCALAPPDATA%\AgentConnectorQualification\ClaudeSubscription\config` profile and confirms paid usage credits are disabled for that account, run the native status, policy and builtin inventory checks:

```
node experiments/claude-qualification/subscription-smoke.mjs --preflight
```

To submit one generated task to the first-party provider, the operator must explicitly request the model run. It repeats preflight:

```
node experiments/claude-qualification/subscription-smoke.mjs --run-subscription-smoke
```

The pinned CLI uses a scratch workspace and home, the dedicated native login and the fixed Sonnet model. The launcher supplies no API key or custom provider URL. It permits at most three model turns within a 90-second child deadline and implements no retry or paid fallback. Native credit settings remain the owner's control. The CLI can update its own dedicated account state. The runner leaves the profile in place and never scans its login files.

The disposable ledger contains one generated record. Only after matching native init can its unit search and read it. Success requires the genuine response to return the exact generated quote, two successful read debits and unit teardown. All reported output is status or counts. The external arm requires a separate observed pass. Local refusal tests alone do not establish authenticated provider use or authorize access to project data.

The pinned CLI emits init after it receives the first input. That input is a fixed, public test instruction. A real-data launch must withhold the owner's task text and memory grant until the profile matches. Native `doctor` may check network connectivity during preflight. The launcher disables automatic updates and nonessential traffic for that command.

The subscription trial observes native status, init, the direct relay, read accounting and the returned quote. Hook delivery, process-tree observations and the scan for persisted content belong to the disposable loopback evidence. The subscription trial requests `--no-session-persistence`. For the observed run, a separate presence check found the dedicated profile's `projects` transcript directory absent immediately before launch and after teardown. Its scope was the native project transcript location.

## Owner-authorized task and live revocation

On the pinned Windows installation, run `node experiments/claude-qualification/native-owner-task-check.mjs`. It starts an isolated workbench, native Claude and private relay with a scripted loopback model. Through authenticated owner HTTP it enrolls a generated project, classifies a source and starts a task. The launcher first sends a fixed neutral instruction. Claude emits init once for that turn and again for the owner's turn. The launcher checks the complete first profile before sending the owner's task and checks the second before registering the private relay and issuing the ledger grant.

| Observed on 5 December 2026 | Healthy task | Owner stops task during its second source read |
| --- | --- | --- |
| Owner HTTP response | 200 with the exact generated A quote | 409 with a generic error |
| Private tool results | A search handle and matching quote | Same two results, then an unavailable read returning null |
| Accounting | Two debits, zero active units at exit | Same two debit rows across withdrawal, zero active units at exit |
| Audit | Grant, admitted search and read, revocation | Same sequence followed by an unavailable read with no attributed unit or request content |

The race interposes at the final peer check, posts the owner stop request and verifies the same harness and direct relay are still alive after withdrawal. A matching source under withdrawn enrollment B remains in the ledger and never reaches the model. The task runs in a separate scratch directory throughout. This run does not exercise a native change into B. It qualifies the owner path with the loopback provider; the normal engine still offers no real-data launch profile. [Qualification fixture](native-owner-task-trial.mjs)

## Dedicated subscription through the owner API

The same isolated owner fixture has one explicit subscription mode. It requires the dedicated native sign-in, disabled paid usage credits, and separate authorization for a genuine synthetic trial:

```
node experiments/claude-qualification/native-owner-task-check.mjs --run-subscription-owner-task
```

This submits one fixed search/read task, with generated records in the temporary engine. The launcher shares the native account, policy and plugin preflight with the earlier smoke. It checks the expected native authentication source and effective capabilities on both the neutral and owner turns. First-party evidence comes from the native account status and the host's fixed provider configuration. If native init includes its additional first-party marker, it must agree. The launcher accepts neither a query nor a provider URL from the operator. Native rate-limit events indicating enabled overage, active overage, required credits or rejection end the task.

An owner-task pass requires the generated A quote in the authenticated owner HTTP response, exactly one search and one source debit, the grant/revocation audit sequence, no active unit, and confirmed harness and relay shutdown. The dedicated login directory remains outside fixture cleanup. The fixture cannot inspect the genuine provider's request bodies or count its requests.

During preparation the missing-profile control refused before Claude started. The two-turn authentication predicates and credit refusals passed local tests. The default loopback run exercised the healthy and stopped tasks. Genuine owner-task success, teardown, stop-during-read and expiry are still separate evidence requirements. This command exercises the healthy case only; the earlier one-turn genuine smoke does not establish them. Real project data remains owner-only.

In a subsequent genuine diagnostic attempt, the first turn returned a successful native result. Its wording failed the exact `READY` check. The fixture observed no bound peer and no knowledge effects. That attempt remains a failed qualification.

The launcher now discards the text of a successful, bounded, nonempty bootstrap reply. The reply establishes that the tool-free turn completed. Session identity, recipients and authority come from the native peer, the verified configuration on both turns and the owner’s scoped grant. The launcher continues to reject child events and unrecognized or tool-use content during bootstrap. Only the second verified native init permits registration and grant issuance. Offline tests cover alternate wording and malformed replies.

### Stop and expiry during a subscription source read

Each explicit command runs one generated task under the same account, preflight, four-turn ceiling and two-call disclosure budget as the healthy subscription control.

```powershell
node experiments/claude-qualification/native-owner-task-check.mjs --run-subscription-owner-stop
node experiments/claude-qualification/native-owner-task-check.mjs --run-subscription-owner-expiry
```

Both cases admit the search, then hold the source read at its final OS peer observation. The stop case sends the authenticated owner stop request. The expiry case waits for the launcher's 90-second deadline. The process spends part of that time idle before its neutral bootstrap so the active tool calls stay under the pinned CLI's 30-second progress-event threshold. The normal profile checks still apply on both turns.

Passing requires a completed private HTTP response containing only a null result, the generic owner HTTP 409 response, one unchanged search debit, and confirmed cleanup. The stop audit records revocation before the unavailable read. At native expiry, admission closes while the 15-minute owner grant still exists. The unavailable read precedes the pilot's durable revocation on teardown. The provider's request and response bodies are outside the genuine fixture's observations.

The corresponding local commands use `--loopback-owner-stop` and `--loopback-owner-expiry`. The offline launcher retains its 120-second deadline. The scripted model checks the null tool result directly and delays its final reply past the eight-second grace period to exercise forced shutdown. The subscription result reports whether that run needed forced shutdown.
## Limited real-data rollout decision, 5 December 2026

**Recommendation for owner approval:** authorize one read-only task in the Agent Connector project, in one fresh foreground Claude Code 2.1.337 session launched by Connector. For the first task, limit the project's **Task evidence** collection to one owner-classified real record summarizing the reviewed #84/#85 milestone. The task may search for that milestone and retrieve its exact revision. Keep new and unrelated records private. This proposal requires no selection of excerpts or approvals between tool calls.

| Generated trial using the dedicated personal subscription | Owner response | Private source result | Ledger after exit |
| --- | --- | --- | --- |
| Healthy task, `59b84fb` | HTTP 200, exact generated quote | Returned after an authorized search | Two debits, zero active units |
| Owner stopped an in-flight read, `4c585f8` | HTTP 409, no answer | HTTP 200 with a null result | One search debit, zero active units |
| Native 90-second deadline during an in-flight read, `4c585f8` | HTTP 409, no answer | Admission closure observed at a harness age of 90,010 ms. The source response then completed with HTTP 200 and a null result. | One search debit, zero active units |

Each run passed the launcher's harness/relay shutdown checks and the fixture's independent retained-directory check. The dedicated profile's native project transcript directory was absent immediately before and after every run. In the stop case the owner revoked the grant before the read denial. At expiry the launcher closed admission before the denial and the pilot durably revoked the grant on teardown. No forced drain was needed in the genuine expiry run. The 90-second native deadline is the effective earlier cutoff for this profile. The 15-minute workbench ceiling and the earlier failed exact-wording qualification remain separately documented.

Use the measured read budget for the proposed task: two calls per minute and an aggregate two returned items and 4,096 serialized bytes at both the unit and project levels. The search handle and the source each consume one item. Only the two private read tools are in scope. The project grant stays fixed regardless of directory. No worker launch tools, proposals, cross-project reads or governance operations are part of this first rollout.

The task text and retrieved excerpt may reach Anthropic through the dedicated, first-party Claude subscription. Keep paid usage credits disabled. Under ADR 0003 the trusted local installations run as the owner; another process under that account can bypass the supported API controls. **Stop active task** blocks subsequent reads. **Withdraw Claude trust** also prevents future task launches until the owner opts in again. Withdrawal cannot recall text already delivered.

The released engine still grants no agent access to real collections. Approval would authorize wiring and activating this narrow profile through the existing owner workbench and running the one scoped task. No real record was used in qualification.

### Owner authorization

The owner approved this one-task rollout on 5 December 2026. The authorized source is one real milestone record about PRs #84 and #85 in the Agent Connector project's **Task evidence** collection. The recipient is the dedicated first-party Claude subscription in the qualified foreground session. The authorization covers one search and one exact source read within the limits above. It does not authorize a second task or ongoing access.

PR #87 consumed that authorization. Claude returned the exact milestone quote. The retained pilot ledger recorded one search, one source read, 784 serialized bytes and zero active units after revocation. Trust was withdrawn.

## Normal workbench

The generated qualification ran the normal engine with and without its startup flag, then exercised the owner HTTP flow with the installed Claude CLI and a scripted loopback provider. Two generated project records matched one query. Claude received the sole shared revision and returned its exact quote. The audit recorded a search and a read. The task ended with zero active units and its private scratch removed. Reproduce on Windows with `node experiments/claude-qualification/workbench-read-check.mjs`. This experiment uses disposable ledgers and generated profile directories.

Independent review caught an early process exit during controlled shutdown. The engine now revokes immediately and waits for native teardown within the desktop supervisor's five-second deadline. In the generated restart check, app shutdown during an admitted read took 46 ms. Invoking the Windows SIGTERM handler after an owner stop took 43 ms. Both arms suppressed the answer, left one debit on the revoked unit, removed scratch and completed a fresh task after reopening the same ledger. The signal arm invokes the handler inside the child process. A preliminary fixture omitted PowerShell and could not establish the relay lifetime, so that run retained its generated scratch. Reproduce with `node experiments/claude-qualification/workbench-shutdown-check.mjs`.

The ordinary Windows engine can host a fresh read-only Claude session with its own empty scratch workspace. Standard desktop and CLI startup leave this feature off. After separate owner approval for real records, an operator can start the normal engine with `npm run engine -- --claude-memory-reads` and open the existing workbench. The dedicated subscription profile, pinned native client and first-party recipient checks from the pilot apply. Keep extra usage disabled. No API-key fallback is configured.

In Knowledge settings, the owner enrolls a registered project, trusts the workbench Claude profile and chooses which records belong to **Task evidence**. New records default to **Owner only**. **Authorize and run this task** starts one fresh session with search and exact source retrieval for that collection. A task may run for up to 90 seconds. The project stays fixed when the agent changes folders. **Stop active task** ends the grant. **Withdraw Claude trust** also blocks new tasks until the owner trusts the profile again. Prompts and retrieved evidence may reach Anthropic. Previously delivered text can remain with the recipient.

The workbench uses the normal ledger's existing rolling limits. Each unit may make 60 calls per minute and receive up to 200 items and 1,000,000 serialized bytes in eight hours. All tasks in a project share 180 calls per minute and 600 items and 3,000,000 bytes in eight hours. The operator for PR #87 has its own smaller budget and spent reservation. Its trust and classifications do not transfer to this workbench profile.

On 5 December 2026 the owner approved and activated repeated, owner-initiated read-only tasks for the Agent Connector project's explicitly shared **Task evidence** collection. The rollout pins the exact enrollment, collection generation and qualified Claude subscription profile. The owner accepted the stated limits, Anthropic disclosure and Trusted Local Agent risks, with paid extra usage disabled. Stage 7 messaging, proposals, verification and owner governance retain their existing authorities. [ADR 0003](../../docs/adr/0003-trusted-local-agent-profile.md) · [ADR 0004](../../docs/adr/0004-task-scoped-project-knowledge.md)

The final review added three regression checks. Revoking the identified Claude session suppresses a buffered answer during teardown while an unrelated session revocation leaves delivery intact. An exclusive SQLite lock in the engine data directory prevents a competing port from taking over the ledger and releases on process exit. If the engine cannot confirm native teardown, it refuses subsequent tasks until restart and reports shutdown failure. The generated pre-identification check exercises this failure before any model call or grant, intentionally retaining scratch for inspection. Run it on Windows with `node experiments/claude-qualification/workbench-shutdown-check.mjs --pre-identification`.

### Pinned desktop and CLI deployment

At activation, the normal desktop trusted the pinned profile. The collection contained zero shared records, with zero units and zero read debits. Activation submitted no real task.

For an owner-approved rollout, the Windows desktop and ordinary CLI read the same owner-local file, `claude-memory-reads.json`, in the engine data directory. The default location is `%LOCALAPPDATA%\agent-connector\claude-memory-reads.json`. An explicit `AGENT_CONNECTOR_DATA` selects another engine directory. Use a regular UTF-8 JSON file without a BOM, with this shape. The path and UUIDs below are examples.

```json
{
  "version": 1,
  "profile": "6add769c7f41e8bdadc2ff601a1af4fc49a0fdb2ab08464be078642d756ffdfd",
  "projectRoot": "C:\\Projects\\approved-project",
  "enrollment": "5f5db366-9f75-4556-94aa-6ecfa21779ec",
  "collection": "f8be132d-b1ab-429a-aa1b-e5dba565e314",
  "collectionName": "Task evidence"
}
```

1. With the marker absent, start the maintenance engine with `--claude-memory-reads`. In the authenticated workbench, register and enroll the intended project, configure **Task evidence** with new records **Owner only**, and classify only the approved existing items. Capture the canonical project root and the current enrollment and collection IDs from the owner APIs. Leave Claude trust withdrawn and stop that engine.
2. Write the marker in the selected data directory and restart the desktop or ordinary CLI. Both use the same engine startup. The marker pins the qualified subscription recipient and the exact ledger scope. The owner must still grant trust and initiate each task through the workbench.
3. To withdraw, use **Withdraw Claude trust**, remove the marker, and restart normally. The running pinned host rechecks the file and scope before grant, memory access and final answer delivery. An observed removal, malformed marker or different pin ends that deployment for the rest of the engine process. A changed collection generation requires a new owner-approved marker.

An invalid installed file disables the launch path even with the explicit flag. An unflagged engine with no marker offers no Claude task launcher. A maintenance engine started with only the explicit flag relinquishes its broader scope if it subsequently observes a marker. No marker installs a provider credential, grants trust, classifies an item or starts a task. The same-account deployment limitations in ADR 0003 apply.

### Observation profile

With the owner's approval of 10 December 2026, the marker can name the observe profile `e29825356d37afea5dc2f4b40e637596a6b63e2f3471d9d3abc5d811bda178cd` instead of the read profile. All other fields keep their values. The engine then declares `memory_propose` on the private transport, launches with the observe tool list and allows six model turns. Each task stays read-only unless the owner opts in for that task. Limits, provenance and owner review are described in [Observation candidates](../../docs/stage-8a-observation-candidates.md#real-data-rollout). The owner trusts each profile separately.

### Compatible builds

Profiles name the qualified native surface rather than one build. Claude CLI 2.1.341 passed every generated and genuine arm above on 10 December 2026 and is registered alongside 2.1.337. The existing read profile, trust and marker therefore stay valid. Future builds follow the [compatibility qualification](../../docs/claude-compatibility.md).
