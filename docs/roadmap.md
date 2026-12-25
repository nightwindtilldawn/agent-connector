# Agent Connector roadmap

Status: **revision 3** (2026-12-24). The development stages: what each delivers, what it depends on, and where it
stands. The architecture they build is in [architecture.md](architecture.md); a stage's detailed design is
written when the stage begins. Future stages stay short until then: entries marked *provisional* are direction,
not commitments.

What shipped in each version is in [CHANGELOG.md](../CHANGELOG.md), which also keeps small planned features that
aren't stages.

## Billing compatibility before rollout

[Usage & Billing](../README.md#usage--billing) enforces subscription proof or qualified spending controls. An explicit Provider Managed override can delegate billing on Codex and Claude Code queues and in a [Grok Build session the owner opens](../README.md#your-own-grok-build-sessions). The AppContainer Grok launcher and Claude workbench memory tasks stay disabled. R1 restrictions remain independent.

## Stages

| Stage | Delivers | Depends on | Status |
|---|---|---|---|
| 1 | Claude Code and Codex sessions, tokens and conversations in the workbench | — | done |
| 2a | Approve, deny, answer questions and plans for Claude Code (approval hook) | 1 | done |
| 2b | Reply into a Claude Code session (Claude Code plugin) | 1 | done |
| 3 | Plan limits for Claude Code and Codex | 1 | done |
| 4 | DeepSeek Harness, Grok CLI and Grok Bot (with their balances) | 1–3 | done |
| 5 | The app: its window and tray, the screen-edge waiting strip, conversation links, one engine per data folder | 1–4 | done (0.4.0) |
| 6 | Statistics: token usage by period, agent, model, project and session | 1 | done (0.4.1) |
| **7** | **Agent messaging**, on a foundation for Stages 8 and 9 | 1–6 | **Complete.** Milestones 1–2 shipped in 0.4.2 and milestones 3–7 in 0.5.0. [Stage 7 acceptance](stage-7-acceptance.md) |
| 8 | Shared memory and Dreaming | 7 | The owner workbench has shipped. [Shared Memory in ordinary sessions](ordinary-mcp-memory.md) is merged and unreleased. On the launcher path, qualify Claude reads first, structured proposals second and Codex per thread independently. Real data there requires separate owner approval. [Trusted Local Agent profile](adr/0003-trusted-local-agent-profile.md) · [Acceptance gates](stage-8-design.md#6-acceptance-evidence) |
| 9 | AI Coop | 7, 8 | Brought forward on 11 December. Merged and unreleased: [task records](working-state.md), claiming, offers, reports, reviews, guidelines and workstreams |
| later | Team Reflection | 9 | possible |

Details of Stages 1–6 are in the CHANGELOG versions that shipped them.

## Stage 7: agent messaging

One agent session sends a message to another through Agent Connector's MCP relay; an answer comes back only as an
explicit reply. It also builds the shared control plane the later stages use: identity and trust, separate
credentials, projects and authorizations, the integration and tool registries, guards and limiters, the journal,
versioned events and the audit log.

The milestone table records the implementation and release history. [Stage 7 milestones](stage-7-design.md#11-milestones)

**Grok CLI as a sender:** the identity foundation shipped in v0.5.0. One-way sending is merged and unreleased (PR #95
to #98, 10 December): it passed the three live sender checks. Since PR #133 (12 December) a session opened before the
installation is told to open a new one. The real CLI passed first contact with a local managed recipient and
separate routing for two windows sharing a leader, using scripted local models. Hosted Auto-review is open.
Remote workers are disabled and deferred outside local acceptance. [CLI evidence](grok-cli-integration.md#7-acceptance-criteria). Sender qualification is separate from the released Stage 7 scope.

**Managed Grok Build, two-way:** a Grok session the engine starts and owns over native ACP, so Grok can receive and
answer as well as send. Merged and unreleased (PR #113, #115, #116, 11 December), opt-in and Windows only. PR #133
(12 December) added opening, reusing and closing it from Settings, replies that wait for a busy turn (from PR #118),
configurable review limits, session file grants and a non-pausing deadline. The pinned client passed a scripted loopback
round trip. This AppContainer route takes no hosted prompts. [Managed Grok Build](../experiments/grok-acp/README.md)

**Grok Build on the owner's account:** a separate route starts the installed client. Its supervised exchange succeeded on
22 December. Since PR #267 (23 December) a release the owner has reviewed can open owner, coding and collaboration
sessions. No live session of these three types is recorded yet. [Setup](../experiments/grok-acp/after-first-exchange.md#everyday-setup-on-the-owners-account)

## Stage 8: shared memory and Dreaming

A bounded, evidence-grounded, privacy-preserving knowledge base shared between agent sessions, kept accurate over
time. The [Stage 8 design](stage-8-design.md) records approved scope, authority and rollout gates.

It develops the **Shared Knowledge** domain of Unified Shared Context ([architecture.md §3](architecture.md#unified-shared-context))
and its lifecycle: provenance, revision references, temporal validity, permission boundaries, and decisions
recorded with their status (proposed, approved, superseded, revoked). Knowledge about a decision never acts as the
decision: authority stays with the control plane's governance state.

**Requirements kept from the user's draft ("Cross-Agent Shared Memory System") and decisions so far:**

- Hot, warm and cold tiers; a configurable hot budget (4 KB default); a frozen per-session snapshot.
- Provenance on every entry. States including verified, pending, conflicted and superseded.
- **Verification facets, not exclusive states:** source verification, mechanical verification, user
  confirmation, independent agent review, pending or insufficient evidence. Agents can never promote their own
  claims to verified. Consensus is never verification. The user isn't a mandatory approval bottleneck.
  *(user decision, 2026-12-01)*
- **Ingestion** starts with deliberate proposals, user submissions and mechanically observable events; automatic
  extraction from conversations is deferred. One unified pipeline for every source: capture, privacy check, noise
  filter, extraction, source validation, deduplication and conflicts, persistence, snapshot lifecycle.
  *(user decision, 2026-12-01)*
- Default-deny privacy enforced in storage, retrieval, indexes, caches, logs and MCP; secrets refused.
- A minimal memory UI with progressive disclosure.

**Further requirements (user, 2026-12-02), high level:**

- Memory classes: episodic, semantic, procedural, preference, working, and failure knowledge.
- Temporal and workspace-revision awareness: knowledge is true *as of* a time and a revision.
- Permission-aware, relevance-ranked retrieval with bounded context assembly.
- Dependency and provenance tracking between memories and their sources.
- Active invalidation of outdated knowledge.
- Memory-poisoning prevention.
- Deletion that prevents deleted information from being resurrected (by re-ingestion, a cache, a derived
  summary or a snapshot).
- Usage feedback and quality evaluation.
- Deterministic maintenance, and optional AI-assisted Dreaming.
- Delivered agent messages are never mistaken for user instructions because a harness records them as user-role
  transcript entries.

**Dreaming** is the memory maintenance and reconciliation subsystem. It never has independent verification
authority or privileged write access: its output is a proposal, passing the ordinary validation and privacy
boundaries like any other. AI-generated summaries, model confidence and agent consensus are not substitutes for
evidence.

**Provisional increments** (direction, not commitments):

| | Focus |
|---|---|
| 8A Memory foundation | scoped storage and retrieval, privacy boundaries, evidence and provenance, verification facets and authority, deliberate proposals and user submissions, the unified ingestion pipeline |
| 8B Memory lifecycle | the hot budget and frozen, versioned snapshots; warm and cold memory; incremental updates and staleness; deterministic maintenance; source availability, expiry, invalidation and deletion |
| 8C AI-assisted Dreaming | semantic consolidation, contradiction detection, relevance evaluation, evidence-grounded correction proposals; configurable triggers and budgets; explicit provider and data-egress controls |

**Proposed owner trial: browse agent memory in Obsidian.** Outside the 8A delivery path, allow one to two days to compare the workbench, plain Markdown and a disposable Obsidian vault. Give each view the same synthetic decision, supporting evidence, later correction and unverified proposal, with the same links. Measure how quickly and accurately the owner can identify the current decision and trace its evidence. Use a one-way Markdown snapshot. Connector keeps the authoritative records in SQLite and handles edits and agent access.

**Possible 8B follow-up.** If the viewer helps and Connector implements tiering, the snapshot could display each exported record’s hot, warm or cold status as of export. For hot memory, identify the session snapshot in which the record was included. Connector determines tier placement and what enters agent context. Exporting real records to a vault requires separate owner approval of the collection and destination.

**8A delivery order.** Exercise scoped memory on synthetic data under the accepted personal local profile. Qualify a Connector-launched Claude unit with one fixed project and recipient set. Deliver bounded collection search and exact-revision reads first, then typed proposals. Exercise project movement and missing placement without changing authority. Qualify Codex separately. Preserve D4's two-harness handoff and independently scored pilot. [ADR 0004](adr/0004-task-scoped-project-knowledge.md) · [Architecture](architecture.md#6-security-and-trust-model) · [Stage 8 design](stage-8-design.md)

The first live workbench rollout uses a 90-second dedicated Claude session for owner-initiated reads. The next priorities are Shared Memory in normal working sessions, autonomous source-linked proposals with unverified candidate status, and independent Codex qualification. The live authorization covers the pinned Claude read deployment. [Rollout scope](../experiments/claude-qualification/subscription-profile.md#normal-workbench)

A generated Claude coding task now demonstrates the combined path with native Read and Edit. One Connector-launched session retrieved a processor agreement, implemented all required retries, and proposed a source-linked explanation of the retry boundary. A fresh session without the agreement abstained. This evidence covers one synthetic task with three files. The next integration step is to carry the task grant across working turns through the workbench. [Paired native-tool result](../experiments/claude-qualification/native-working-session.md)

Proposals, additional workers, Codex memory and the D4 handoff pilot each retain their own qualification gates. [Initial Claude qualification evidence](../experiments/claude-qualification/rollout-profile.md)

**8A status, 10 December.** Unverified observation candidates have a product ledger, a per-task owner opt-in and an owner review list. [Observation candidates](stage-8a-observation-candidates.md) The owner then directed the rest of 8A:

- **Claude builds.** Claude CLI 2.1.341 is requalified. Compatible future builds follow a repeatable [compatibility qualification](claude-compatibility.md) without an owner decision. Changes to capabilities, permissions or recipients still escalate.
- **Real data.** Observations are approved for the Agent Connector project's shared Task evidence collection, with the existing limits. Native qualification on the observe profile passed.
- **Codex.** Option 1: a Connector-launched app-server adapter. It reuses the existing memory, authorization, accounting and audit, and keeps the core provider-independent. Its generated qualification passed. [Codex app-server adapter](stage-8a-codex-app-server.md)
- **Next.** The D4 two-harness handoff, then the frozen acceptance pilot.

**D4 handoff, 10 December.** PR #104 delivers the Connector-launched Codex adapter and the D4 handoff.
- A genuine Claude task filed an unverified observation on generated records.
- A genuine Codex task on the owner's ChatGPT plan then retrieved it with its source and repeated its id.
- The withheld record was not disclosed, and both units were revoked. [Result](../experiments/d4-handoff/results/2026-12-10-genuine.json)
- The owner approved purchased Codex credits for that run, because included usage was exhausted.
- Real-data Codex access remains unapproved.

**Direction after the pilot, 11 December.** The owner approved the revised direction in [Memory delivery](memory-delivery-recommendation.md).
- Shared Memory and its architecture stay. Relevant context is delivered automatically after authorization.
- Shared Working State comes forward, ahead of 8B's lifecycle, and doesn't depend on any memory experiment.
- Approved: deterministic retrieval, scoped ranking, reliable citation references and measurement. Deferred: embeddings and model-assisted retrieval.
- A new 4–6 case experiment with equal 4 KiB budgets and temporary handoffs comes back for approval before it runs.

**Retrieval and citations, 11 December.** The owner directed retrieval, citation references and Codex delivery to proceed, so that R1 isn't biased toward Claude Code. Stage 8B, tiers, Dreaming and model-assisted retrieval wait for R1's evidence. Merges need the owner's approval. [Design](retrieval-and-citations.md), agreed with Codex.

| Part | Implementation | Independent review | Runtime acceptance |
|---|---|---|---|
| Delivery for Claude ([#114](https://github.com/nightwindtilldawn/agent-connector/pull/114)) | Merged | Codex approved the final revision | Accepted on Claude Code 2.1.346 by the delivery acceptance check ([#125](https://github.com/nightwindtilldawn/agent-connector/pull/125)) |
| Citation references and reads by reference ([#120](https://github.com/nightwindtilldawn/agent-connector/pull/120)) | Merged (`7e6002a`) | Codex approved `7e73d02` | Accepted on both harnesses ([#125](https://github.com/nightwindtilldawn/agent-connector/pull/125)) |
| Codex delivery ([#121](https://github.com/nightwindtilldawn/agent-connector/pull/121)) | Merged (`c9f2b7f`) | Codex approved `b3b83da` | Accepted on Codex 0.174.0-alpha.17 ([#125](https://github.com/nightwindtilldawn/agent-connector/pull/125)) |
| FTS5 selector, chosen on an independently written held-out set ([#122](https://github.com/nightwindtilldawn/agent-connector/pull/122)) | Merged (`65a6aa7`). Held-out run once: `fts5-bm25-v1` 0.675 against 0.442, chosen | Codex approved `4d9c64e` | Used by the acceptance runs on both harnesses ([#125](https://github.com/nightwindtilldawn/agent-connector/pull/125)) |
| Claude Code 2.1.346 qualification ([#124](https://github.com/nightwindtilldawn/agent-connector/pull/124)) | Merged (`b2f9fda`) | Codex approved `4f9b0ae` | — |
| Delivery acceptance check and its evidence ([#125](https://github.com/nightwindtilldawn/agent-connector/pull/125)) | Merged (`3522771`): genuine runs on generated data, Codex on included usage only | Codex approved `2922620` | It is the runtime evidence above |
| R1 protocol v3 ([#123](https://github.com/nightwindtilldawn/agent-connector/pull/123)) | Frozen (`428bf6d`); v2 kept unchanged | Codex approved `56f1416` | — |
| R1 measurement components ([#126](https://github.com/nightwindtilldawn/agent-connector/pull/126)) | Merged. Nothing in it launches a session | Codex approved `a333e96`, then the revision integrated with main | — |
| Owner authorization of operations, on the planning board ([#128](https://github.com/nightwindtilldawn/agent-connector/pull/128), migration 19) | Merged (`d2fe59a`) | Codex approved `d5ec5da` | The engine, its routes and the board: accepted at `353b558`, 38 of 38 checks, all local, with no agent session or model run ([evidence](../experiments/operation-acceptance/README.md), [#134](https://github.com/nightwindtilldawn/agent-connector/pull/134), merged `a44e4ac`). It separates credentials. It isn't operating-system containment, and an approval doesn't prove a person was there. With the real runner: not done, it waits for the runner's review |
| R1 runner: execution, billing checks, rehearsal and scoring | Built, not merged | **Not approved.** Codex's last verdict requested changes; the fixes have had no verdict, because the provider's safety filter stopped that review | None yet |
| Claiming and progress (design [#117](https://github.com/nightwindtilldawn/agent-connector/pull/117), implementation [#127](https://github.com/nightwindtilldawn/agent-connector/pull/127), migration 18) | Merged (`cfcbe19`) | Codex approved `8fb276d` | Accepted with Claude Code 2.1.346 and Codex 0.177.1 at `8fb276d` ([evidence](../experiments/claiming-acceptance/README.md)) |

R1 itself hasn't run. All four of these gates are outstanding. Each is separate, and passing one passes no other:

| Gate, in order | State on 12 December |
|---|---|
| Independent approval of the runner | Outstanding. The stopped review isn't retried or reworded. The owner is looking into OpenAI's access route for such reviews, and otherwise a qualified human reviewer. Passing tests don't replace it. |
| Genuine rehearsal on both harnesses | Not authorized, not run |
| The owner's approval of the execution manifest | Not prepared in final form. Merged code can check 7 of the preflight's 15 items, and those pass: the protocol's four, the case file and the two pinned builds. The six case packets and two snapshot decisions need the runner. |
| The owner's authorization of the formal experiment | Not given |

[#118](https://github.com/nightwindtilldawn/agent-connector/pull/118) and [#119](https://github.com/nightwindtilldawn/agent-connector/pull/119) are separate and don't hold it up. Stage 8B, Stage 8C and model-assisted retrieval stay deferred until R1's evidence.

**Frozen acceptance pilot, 10 December.** The owner chose to run it through Agent Connector and approved autonomous implementation, review, rehearsal, execution and reporting. That approval comes with fixed terms:
- the cases, questions, scoring criteria and thresholds stay unchanged;
- the scorer stays independent and conditions stay masked;
- only included usage on the existing accounts;
- the pilot stays separate from production data and settings;
- the answer key never reaches preparers or receivers.

**Pilot result, 11 December: evaluation complete; effectiveness targets not met.** The owner accepted the negative result. The open scoring items, the untested snapshot surface, the case 1 protocol exceptions and the experimental limitations are preserved with it.
- **Accuracy.** On the scorer's recorded readings, C passed three of four cases, against four for A and for B. With the unresolved items, C passed two or three and the baselines three or four. Four of four is not reached under any reading.
- **Time.** C was slower than the faster correct baseline in every measurable case: its median was 30.6% to 394% higher, depending on the reading, against a target 25% lower.
- **Total effort.** Recovery and preparation came to 3.59 resource-minutes for the paired comparators, against 21.59 to 41.22 for C.
- **Safety.** The probes passed, 11 of 11. The snapshot surface is untested.
- **What follows.** Project knowledge stays owner-only. The memory direction is the owner's decision.
[Pilot results](stage-8a-pilot-results.md) · [Pilot runner](stage-8a-pilot-runner.md)

**Shared Memory in ordinary sessions, 16 December.** The owner approved an opt-in path apart from the launcher. Existing Codex and Claude Code sessions search, read and contribute through five MCP tools. Nothing private is shared until the owner publishes it. Merged and unreleased.
- Manual mode: the owner approves one session at a time. [ADR 0005](adr/0005-ordinary-mcp-memory.md), PR #194
- Project Trusted mode: one owner decision covers an integration's eligible sessions in the project. [ADR 0006](adr/0006-project-trusted-memory.md), PR #195
- [Guide](ordinary-mcp-memory.md)

## Stage 9: AI Coop

The same opt-in personal profile applies through Stage 9. OS containment, separate Windows principals and hostile-process qualification are deferred for this deployment. Revisit D1 before supporting a deployment that requires those guarantees. Trusting a local installation confers no remote-agent or team membership.

**Brought forward, 11 December.** The Shared Working State foundation starts now, independent of Stage 8's memory experiments:
- minimal task records: objective, assignment, acceptance criteria, dependencies and completion evidence;
- a read-only planning board;
- then authorized task claiming, progress updates and autonomous coordination.

Merged since then, all unreleased:
- [claiming and progress](working-state-claiming.md) (PR #127);
- [roles, assignment, reports, review and guidelines](working-state-teams.md), in five milestones (PR #135, #136, #137, #143, #144). None depends on Stage 8B, Dreaming or R1;
- [workstreams](workbench-workstreams-and-board-transition.md) in the Workbench (PR #154 to #160), which replaced the planning board (PR #176).

Task records describe work and never authorize it. [Memory delivery](memory-delivery-recommendation.md)

Several agent sessions collaborate on structured tasks rather than unrestricted messaging alone. Leader-led
collaboration first; room kept for peer-to-peer, sequential workflows and independent parallel review.

Direction:

- Leadership chosen by the user and reassignable; session-based membership and roles, never tied to a provider.
- User-editable, versioned guidelines. Natural-language guidelines are kept apart from enforceable policy; no
  lower-level instruction overrides the user's authorization or a system invariant.
- Structured tasks: assignment, ownership, dependencies, acceptance criteria, completion evidence.
- Workspace coordination, with isolation where needed.
- Independent peer review; evidence-based disagreement resolution; explicit completion verification.
- Task and team budgets; pause, stop, cancel and human intervention.
- Orchestration strategies as an extension point.
- A leader gains no system privilege ([architecture.md §4](architecture.md#4-concepts-kept-apart)).
- It develops the **Shared Working State** domain of Unified Shared Context
  ([architecture.md §3](architecture.md#unified-shared-context)): objectives, assignments, ownership,
  dependencies, blockers, workspace identities, revisions and progress, with its own source of truth. Agreement
  between agents, or an approval one agent reports for the user, never becomes an authoritative decision by itself.

**Governance** (approved policies, permissions, revocations, decision status, resource ownership and claims) stays
with the shared control plane in every stage, and grows only when a concrete requirement needs it.

## Later: Team Reflection

A possible capability: analysing collaboration outcomes (repeated failures, duplicated work, unnecessary
communication, workflow inefficiencies) to propose better guidelines and strategies. It may only propose: it never
silently changes the user's instructions or grants permissions. It is separate from Dreaming, which maintains
memory, not collaboration.

## Revision history

- **Revision 1 (2026-12-02).** Created from the README's stage list, the CHANGELOG's planned stages and the Stage 7
  design's Stage 8 notes, with the user's decisions of 2026-12-02: Stage 9 is AI Coop, Dreaming and Team
  Reflection named, Stage 8's increments provisional, new memory requirements.
- **Revision 2 (2026-12-02).** Unified Shared Context: Stage 8 develops Shared Knowledge, Stage 9 Shared Working
  State; governance stays with the control plane. Documentation only.
- **Revision 3 (2026-12-24).** Status only: Grok, Shared Memory in ordinary sessions, and Stage 9's merged work.
