# Grok execution profiles and the first live milestone

20 December 2026 · Windows x64 · [baseline 1767eea](https://github.com/nightwindtilldawn/agent-connector/tree/1767eea18392c1d2cb666942971aced02a9d0551) · Offline evidence and proposal only

The [offline product milestone](offline-product.md) supersedes the proposed implementation steps below. The findings about live operation and the three trust boundaries still apply.

## Recommendation

**Start with one owner-opened, fresh unified native session under a separately approved Trusted Local profile.** It is the shortest engineering path if the owner accepts automatic reads outside the project and an admissible funding route exists. The pinned client already exchanges text, stops mid-stream and works with the existing Connector relay in disposable tests. The first useful live milestone is an owner prompt, a correlated answer, Stop, close and confirmed cleanup. Add one owner-approved peer exchange as the next milestone. Neither milestone needs history restoration.

**No profile qualifies for hosted turns today.** Keep the existing [Workbench launcher](../../src/grok-managed.ts) at initialization only. Creating a Trusted Local candidate requires a new decision alongside [ADR 0003](../../docs/adr/0003-trusted-local-agent-profile.md). It cannot inherit the current launcher's permissions or waive its isolation requirements. If outside reads are unacceptable, stay isolated. If auditable API funding is the priority, join the shared API work after its accounting decisions. An API key alone changes neither filesystem access nor the execution boundary.

The three profiles below are separate test configurations. Keep execution environment, client, destination and funding independent in the implementation. Never switch automatically on denial or failure.

## Evidence by capability

The native column describes **same-account experiments** with unified Grok Build 2.0.15, never an approved Trusted Local installation. The API column concerns a future owner-operated harness under [#202](https://github.com/nightwindtilldawn/agent-connector/pull/202). The isolated column describes the current Windows AppContainer contract. Results do not transfer between columns or from the legacy standalone client.

| Capability | Unified native candidate | API-funded candidate | Isolated unified client |
|---|---|---|---|
| Session creation | Fresh native session, private pipes, selected synthetic model, no relay required | Local endpoint works as a harness experiment. API identity, destination and credential source unverified | Handshake, connection reuse and close pass. Native creation fails on drive-root metadata access |
| Messaging | Generated owner text and assistant response matched. A refused endpoint closed the route | Scripted requests and refusals observed. Complete mediation of a real API route unproven | Blocked after handshake |
| Cancellation | Stop during streamed text returned to idle. Another turn succeeded | Local interrupt is useful evidence. Remote stop and charges in flight unknown | Job teardown verified. No active model turn to cancel |
| Graceful recovery | Two completed turns replayed in order after explicit close. Separate cancel and close case retained all displayed text | No qualified API session restore or reconciliation binding | No unified session to reload |
| Crash recovery | Idle job stop retained both turns in the sample. **Mid-stream stop lost displayed assistant text** | No API restart evidence for the client. Billing restart has separate synthetic tests | Process cleanup tested. Conversation continuity unavailable |
| Collaboration | Private peer, first-contact decision, correlated reply and review separation passed with relay enabled | Deferred. No API team or automatic dispatch authority | No relay or project access in the managed handshake |
| Billing | No enforced included-only proof or qualified native queue | Engine tests pass with simulated receipts. Gateway, source proof and final settlement remain open | All hosted dispatch refused even after billing changes |

### Dependencies and test boundaries

| Test independently | Minimum evidence | What remains separate |
|---|---|---|
| Create | Exact build and configuration, launch identity, permitted startup effects, transport negotiation, new native ID, model and shutdown | Discovery connects a pipe. It cannot establish a native session. No peer, message or recovery needed |
| Message | A live authorized session, one prompt ID, matching response and terminal result, rejection of busy or stale routes | User chat needs no MCP relay, saved history or task role. A delivery receipt alone cannot prove completion |
| Cancel | An active correlated operation, matching cancelled result, idle or confirmed shutdown, no lingering approval. Test pending permission, streaming and timeout separately | Cancellation can be exercised before any successful answer. It proves neither durable history nor final cost |
| Graceful restore | A saved session, confirmed close, matched identity, workspace and model, full provider replay signal **and** ordered expected history on a fresh route | Needs populated turns to prove content. Does not require a crash pass. Old grants, counters and acknowledgements must stay inert |
| Crash restore | Known pre-failure events, abrupt process loss, fresh identity, exact durable prefix and explicit outcome for interrupted work | Exercise idle and in-flight loss separately. Never assume a close, retry a missing prompt or replay a tool effect |
| Collaborate | Live messaging plus corroborated relay, scoped grants, project placement, first contact, direction, reply correlation, budgets and revocation | Task delegation and review need their own roles and author separation. No dependency on memory or recovery for fresh work |
| Bill | Check owner policy and funding proof before each potentially chargeable effect, including startup, load, retries and auxiliary requests. Bind budgeted work to the engine operation ID | Billing can be tested on an inert adapter. A live turn requires admission. Monitored spending requires targeted cancellation. Receipt recovery must work even with conversation recovery disabled |

For the first live milestone, require reliable Stop and cleanup even though a transport can technically send without them. On interruption show an unknown outcome, close the route, preserve pending exposure and require an explicit new action. A separate owner decision is needed before any hosted test, even with generated text.

## What the offline checks established

The [new probe](profile-check.mjs) reuses the [scripted endpoint](local-host.mjs), existing ACP adapter, process job and bounded [frame reader](../provider-qualification/acp-frames.ts). It uses a temporary home, synthetic key, generated markers, in-memory ledger and a loopback peer that never forwards requests. The peer emits text only. The native harness still offers tools. The absence of a Connector relay does not disable its own built-ins. No real profile, hosted inference, provider account, machine-wide trust setting or production ledger was used. The same-account experiment provides no independent guarantee against all other network traffic.

| Scenario | Observed result |
|---|---|
| `create`, `message` | Test creation alone, then in a separate run verify one matching exchange and idle state without MCP |
| `stop` | One completed turn, one stalled after a visible chunk, correlated Stop, then another successful prompt. No load required |
| `close` | Explicit native close acknowledged. Fresh client replayed all four user and assistant markers in order |
| `cancel` | After Stop, a further turn and acknowledged close, all six displayed markers returned. Replayed text alone says nothing about cancellation status |
| `crash-idle` | Killed the owned job after the second idle result without native close. Four of four markers returned in the observed run |
| `crash` | Killed the job after the second assistant marker appeared while the response remained open. Load passed the adapter's full-replay check, but only positions 0, 1 and 2 returned. The exact comparison failed repeatedly |
| `refuse` | The endpoint rejected the requests and the session became unavailable. No fallback was authorized |

This is a comparison against **displayed synthetic text**. The provider may persist only completed output. The missing partial response does not establish loss of a completed turn. For each accepted reload the adapter checked the saved native ID, model, workspace and replay label. The probe required a fresh Connector address, refused the old one and saw zero non-list requests at the simulated endpoint through load. The Workbench's bounded transcript cannot certify arbitrary histories, compaction, external effects or billing. The existing peer fixture separately restarts the engine, rebinds its relay and rejects review of the recovered author's own work.

The [isolated lifecycle check](native-check.mjs) reproduced the [earlier startup failure](native-session.md) on the same 2.0.15 binary. Earlier runs of 2.0.25 and 2.0.26 failed at the same point. Only 2.0.15 was rerun here. It stops before any conversation. Retain the zero-capability token, pinned executable, private home, job, handle restrictions and cleanup checks. Revisit a corrected pinned client under identical restrictions. Do not grant drive-root rights. Even if creation starts working, the current container has no approved network, credential, workspace or broker path for hosted operation. [Standalone 1.x results](standalone-offline.md) qualify none of those paths.

## Filesystem trust and consent

I reviewed the 18 December owner workspace report `reports/trusted-local-agent-assessment-2026-12-18.md` against the [original file-boundary record](../../docs/stage-8a-file-boundary.md), ADR 0003 and the [managed launch contract](README.md). The comparison below is historical except for the repeated Grok sibling read and isolated launcher tests. The original temporary three-client harness was not part of this checkout.

| Tested configuration | Model-directed paths | Other callers and actual boundary | Required decision |
|---|---|---|---|
| Claude Code 2.1.353 restricted, default permissions | Native Read refused sibling paths. Bash asked outside. Native Write asked inside and refused outside. Bash creation asked in both locations | MCP startup, SessionStart and their children read and created outside. Earlier Claude relay and PostToolUse tests also exposed the readable sibling | Existing ADR scope covers only selected installations and approved configuration. Owner must opt in to that same-account risk and recipients, including configured helpers |
| Codex app-server, desktop package 26.1215.4371.0, read-only thread with on-request approvals | Shell asked even inside. No comparable plain model Read was exposed. Native write was unmeasured | Controlling client's host file RPC read the sibling silently. This does not prove a model can call it. MCP and child read and created outside. Untrusted SessionStart hook did not run | Same limited ADR eligibility with a separate installation decision. Include the controller and relay boundary. A thread setting cannot establish host containment |
| Unified Grok Build 2.0.15, default permission mode | Both Read and Shell read the sibling without a card. Native and shell creation asked in both locations | MCP, SessionStart and their children could read and create outside. A temporary home and process job still share account authority | Outside ADR 0003. Requires explicit policy extension, then a separate installation and configuration opt-in that discloses automatic reads, helper writes and destinations |
| Managed Grok AppContainer | Handshake only. No project path supplied to ACP | Disposable child could write its home but failed the protected sibling, inherited-key and loopback tests. Broadly app-readable resources may remain visible | Keep existing isolation policy. Any change in destinations, network, credentials, storage or broker access needs its own review and consent |

The historical test reversed a Windows account deny across synthetic siblings. The deny also affected the owner. All observed tool requests were declined or cancelled. No conclusion about approved writes, overwrite, deletion or universal product behavior follows. These controls distinguish a client refusal, an approval request and OS enforcement. None proves that a folder picker confines an agent.

**Proposed disclosure before native opt-in.** “Grok can read files outside this project without asking. Enabled helpers can also create files there. Programs running as you may access or alter Connector data, credentials and audit records. Content may reach the chosen provider and configured helpers. Closing the session cannot recall delivered content.”

Bind consent to the engine, principal, executable, effective startup configuration, helpers, launch origin and approved recipient boundary. Refuse unknown startup effects. Invalidate affected evidence on changes. Withdrawal must stop managed work and block retries and queued actions. Re-enabling cannot revive old grants. API Mode additionally needs the exact API organization, credential source and recipients approved. Neither trust nor funding grants project, task or memory access. Keep [task scope](../../docs/adr/0004-task-scoped-project-knowledge.md), [Manual pairing](../../docs/adr/0005-ordinary-mcp-memory.md) and [Project Trusted eligibility](../../docs/adr/0006-project-trusted-memory.md) independent. No new Grok memory eligibility follows.

## Shared implementation and handoffs

**API Mode.** [#202 at 1fa950f](https://github.com/nightwindtilldawn/agent-connector/blob/1fa950fa87672f34b80d6365478451c75d29e9d7/docs/api-agent-routes.md) proposes an owner-opened Claude Agent harness first. The earlier 18 December API Mode assessment considered thin text transports. Use the newer owned-harness proposal for planning. Keep Grok a later consumer. Do not build a raw model loop or a separate gateway. Reuse [SessionLauncher](../../src/session-launcher.ts), [integration capabilities](../../src/messaging/integration.ts), limits, request cards, Messenger, grants, journal, audit and the existing [billing guard](../../src/billing.ts). Keep native wire decoding, model verification and replay details inside the adapter. Select by declared capability and precise route evidence, never by a vendor name in shared policy.

The proposed shared gateway must bind every attempted request to an admitted operation, including retries, background work and continuations. Two completed text prompts produced **five or six non-list requests** across runs. One refused prompt produced two rejections. These counts reflect what reached the scripted peer by observation time. They cannot prove destinations, completeness, cost or a maximum. A configured URL and synthetic bearer prove neither real credential provenance nor exclusive routing. Verify all traffic paths, concurrency, refusal before forwarding, loss of telemetry and already forwarded work before considering a real API key. Keep the real key outside the harness. A local gateway alone cannot isolate same-account software.

**Provider Capability Registry.** [#203 at 39ea813](https://github.com/nightwindtilldawn/agent-connector/pull/203) defines the dimensions. The [in-memory compatibility check](../provider-qualification/route-evidence.mjs) passed all three profile cases on [#204 at 8a2cbcd](https://github.com/nightwindtilldawn/agent-connector/pull/204) and [#205 at 46ea1c7](https://github.com/nightwindtilldawn/agent-connector/pull/205). No additional table, UI, network reader or account write is needed for the experiment.

1. Use a distinct opaque subject for each route, profile, effective configuration and capability. The experiment hashes a fixed-order synthetic tuple. Agree on a shared versioned convention before production use. Include installation and launch identity in the configuration binding. Never include secret values. Qualification and compatibility accept only `harness` and `harnessVersion` as scope keys in these revisions. Adding `route` there is rejected.
2. Query entitlement separately for the exact account, organization and connection as applicable. Availability and plan eligibility remain independent. Require current compatibility and operational qualification for each requested capability. Set evidence expiry or a consumer freshness limit. Recheck on model, route or configuration changes. Unknown, expired, disputed or denied evidence cannot qualify an operation.
3. Capture a per-turn Registry reference for audit. The test retained the historical reference after live evidence expired, rejected an owner pin, isolated accounts and denied unverified billing despite confirmed facts. Settings stays read-only. Do not publish an offline fixture result as hosted qualification.

The [API handoff](https://github.com/nightwindtilldawn/agent-connector/pull/202#issuecomment-7895253593) and [Registry handoff covering #203–205](https://github.com/nightwindtilldawn/agent-connector/pull/203#issuecomment-7895255714) request confirmation of these shared boundaries. No owner agreement or independent approval is assumed.

## Funding and sequence of decisions

| Existing mode | Evidence needed for a live action | Current decision |
|---|---|---|
| Subscription Only | Operation-specific, enforceable included usage with no paid fallback, including retries, helpers and credits | Block. Sign-in, a plan label, balance or disabled top-ups are insufficient |
| Strict Budget | Provider-guaranteed whole-operation ceiling, owner-selected source, reservation, meter and receipt | Block. An estimate, prepaid balance or workspace cap cannot supply that guarantee |
| Monitored Budget | Exact source and owner overshoot acceptance, funded reservation, fresh estimates, targeted stop and definitive final USD charge for that operation | Candidate for #202 only after the shared gateway and settlement decisions. Block today |
| Provider Managed | Independently qualified native queue, current explicit desktop acceptance of uncapped exposure, no unsettled budgeted work and audited handoff | No Grok queue qualifies. A future native option only after separate qualification and consent. Never use for a capped request or silently extend to API Mode |

The [synthetic API checks](../provider-qualification/api-settlement.mjs) exercised the real [meter contract](../../src/billing-meter.ts). A ten-second-old observation during idle time, the stopping threshold and a foreign receipt each caused targeted cancellation. A simulated 50-cent reservation stayed blocked through a later estimate. Only the matching final 44-cent receipt settled it. Gateway estimates, silence, Stop and conversation replay cannot substitute for that receipt. The proposed alternative reconciliation rule in #202 remains an owner and billing-policy decision.

1. **Decide on native trust and funding separately.** If automatic outside reads are acceptable, review a narrowly scoped successor to ADR 0003. Seek verifiable included-only evidence first. If unavailable, the shortest potential native alternative is separate qualification of an explicitly uncapped provider queue, only if the owner wants that exposure. Otherwise keep live use blocked and pursue the shared budgeted route. A budget requirement rules out uncapped dispatch.
2. **Qualify one owner-operated route.** Verify exact effective startup settings, daemon and descendant ownership, destinations, identity renewal, withdrawal during a pending action, tool denials and cleanup. Require independent review of the final integrated tree, green CI and separate approval before a supervised synthetic hosted test. Keep collaboration, memory, auto-start, recovery and real project access off for that test. Verify no unapproved effects or unresolved spend before expanding.
3. **Add collaboration independently.** Reuse the existing relay and project decisions for one authorized peer. Exercise denial, revocation, cross-project refusal and correlated reply. Keep task and review authority separate. A new address never erases prior authorship.
4. **Keep recovery optional.** Qualify explicit graceful restore first. Require compaction, missing and duplicate events, interrupted effects and independent accounting evidence before permitting crash continuation. Preserve failed evidence and never resend uncertain work automatically. Continue isolated checks when a compatible client becomes available.

## Reproduction

**Run record.** Node 24.19.0 on Windows. The focused test command below accounts for 121 passes. The existing synthetic matrix in the separate `grok-replay-assessment` worktree added 60 passes for a combined 181, with zero skips. That unmerged matrix is optional and was left in place at `experiments/provider-qualification/offline-billing-matrix.mjs` (SHA-256 `b59f4f4676b3296cf16e1e5a46fda20d28ace84bc74e490f5d76ef45d7aab2bf`). The two Registry runs added three passes each. The engine TypeScript check passed. These totals exclude the manual native diagnostics and do not represent full CI.

Use Node 24 on Windows with the .NET Framework compiler and the existing pinned 2.0.15 executable. SHA-256 `7e3a8ac96523761f5ff05165f5dd274b6840a21a1822f165cd8725e20842ab91`. Run native checks sequentially outside any outer sandbox that blocks nested AppContainers or temporary hard links. Use only disposable fixtures.

```powershell
$exe = Join-Path $env:LOCALAPPDATA 'AgentConnector\GrokQualification\bin\2.0.15\grok.exe'
node experiments/grok-acp/peer-smoke.mjs --discovery $exe
node experiments/grok-acp/native-check.mjs $exe local
node experiments/grok-acp/peer-smoke.mjs --loopback $exe
foreach ($case in 'create','message','stop','close','cancel','refuse','crash-idle','crash') {
  node experiments/grok-acp/profile-check.mjs $exe $case
}
node --test test/offline-acp-lifecycle.test.ts test/grok-acp.test.ts test/grok-coordination.test.ts test/grok-launcher.test.ts test/grok-recovery.test.ts test/grok-review.test.ts test/session-launcher.test.ts test/billing.test.ts experiments/provider-qualification/api-settlement.mjs
```

Two diagnostics intentionally report failure when the observed limits recur. The native session test reports drive-root metadata denial and the mid-stream crash test reports a missing marker. Keep these as qualification failures. For the Registry experiment, run `node --test <absolute-path-to-route-evidence.mjs>` from a trusted checkout of each Registry revision. It imports that checkout's modules and opens only an in-memory database.
