# Agent Connector architecture

Status: **revision 3** (2026-12-24). The long-term architecture: what Agent Connector is, its principles, its
functional boundaries, the infrastructure shared between them, and its security model. It changes rarely.

- What gets built when: [roadmap.md](roadmap.md).
- How a stage is built: its design document, written when the stage begins
  ([stage-7-design.md](stage-7-design.md) for messaging).
- What shipped: [CHANGELOG.md](../CHANGELOG.md).
- How each part works:
  - Tasks and workstreams: [task records](working-state.md), [claiming](working-state-claiming.md),
    [offers, reports, reviews and guidelines](working-state-teams.md), [reviews in practice](passive-review.md),
    [workstreams](workbench-workstreams-and-board-transition.md), [their roles](workstream-roles.md) and
    [suggestions](workstream-suggestions.md).
  - Team execution and worker grants are described in [independent workstreams](team-workstreams.md) and [ADR 0009](adr/0009-team-workstream-independence.md).
  - Branches, checks, integrations, deployments and restorations: [development coordination](development-coordination.md) and [ADR 0010](adr/0010-development-coordination.md).
  - Memory: [Shared Memory with an existing agent](ordinary-mcp-memory.md).
  - Messaging: [pull replies](pull-replies-design.md), [Grok CLI](grok-cli-integration.md),
    [MCP readiness](mcp-readiness.md).
  - Billing and owner decisions: [billing choices](subscription-only.md), [what was tested](billing-qualification.md),
    [owner-only operations](operation-authorization.md).
  - Installed clients: [checks and upgrades](client-qualification.md), [Claude diagnostic](diagnostic-compatibility.md),
    [its ledger](diagnostic-ledger.md), [Claude builds for memory tasks](claude-compatibility.md),
    [Capability Registry](provider-capability-registry.md), [model selection](model-selection.md).
  - Agents with limited support: [Antigravity Desktop](antigravity-desktop.md), [Muse Code](muse.md).
  - The page: [components](ui-components.md), [colours](ui-color-theme-spec.md), [Run Plan](run-plan.md).

Each decision has one home. This document links to the stage documents for detail rather than repeating them.

## 1. What Agent Connector is

Agent Connector is a lightweight, provider-agnostic **agent control plane** for one person's Windows machine. It
connects, observes, coordinates and governs independent AI harnesses (Claude Code, Codex, DeepSeek Harness, Grok
CLI and Grok Bot, Antigravity Desktop) without replacing them. Each harness keeps its own model, tools, approvals
and conversation; Agent Connector adds what none of them has alone: one view of every session, approvals and
replies from one place, usage and limits, and, from Stage 7, communication between sessions under rules the user
controls.

> **Agents provide intelligence; Agent Connector provides governance.**

It is a from-scratch rewrite of Agent HUD (`jazzenchen/agent-hud-open`, cloned for reference at
`C:\Users\Jerry\Documents\Projects\_ref\agent-hud-open`).

**Shape today:** a modular monolith. An engine (TypeScript on Node 24, SQLite through `node:sqlite`) reads each
harness's own files and talks to their plugins, hooks and MCP relays; it serves a React workbench on 127.0.0.1;
an Electron shell adds a window, a tray and a waiting strip. One engine per data folder.

## 2. Principles

Given by the user (2026-12-01; extended 2026-12-02) for every stage:

- **Design for extension, implement for current needs.** Extensibility, modularity, loose coupling, separation of
  concerns and maintainability, without speculative abstractions or features. An abstraction is justified when
  it has two or more real users or implementations, or a known next-stage requirement. Reusable infrastructure is
  extracted from an existing subsystem when a second real subsystem needs it, not before.
- **Provider-agnostic and capability-based.** Don't hardcode providers, agent counts, roles, capabilities,
  workflows, message routes, visualization behaviour or operational defaults unless technically necessary; when
  unavoidable, isolate the decision and document why. Prefer dynamic registries, capability interfaces and
  configuration (Open–Closed: extend, don't modify core logic).
- **Versioned interfaces and event contracts** (`agent-message/1`, `message-event/1`, ledger migrations).
- **Security is enforced in code.** Least privilege, privilege separation and default deny. Security
  invariants, privacy guarantees and verification authority can't be relaxed by configuration, by agent
  instructions or by anything an agent writes; legitimate behavioural policies are configurable within bounds.
- **Evidence-grounded knowledge and human control.** State and knowledge come from runtime evidence, never from
  what an agent says about itself; model confidence and agent consensus are not evidence. The user can see,
  stop and revoke.
- **Keep the stack.** TypeScript, SQLite, Electron, React, the MCP relay and native integrations, unless a
  concrete limitation justifies a change. No microservices, distributed messaging, vector databases or external
  orchestration frameworks without a demonstrated requirement.
- **Engineering discipline per milestone:** clear module boundaries; existing behaviour preserved; independently
  testable completion criteria, including negative security tests and concurrency tests where they apply;
  implemented guarantees told apart from proposed ones; limitations and unresolved assumptions written down.

## 3. Functional areas

Architectural boundaries, not directories or services: an area gets its own module when its code exists.

| Area | Owns | Exists today in | Stage |
|---|---|---|---|
| **Experience** | workbench, waiting strip and tray, Statistics, Messages, Settings, future collaboration visualization | `web/`, `app/` | 1–7 |
| **Messaging** | messages, exchanges, delivery, the message lifecycle | `src/messaging/` (journal, messenger, framing) | 7 |
| **Shared Memory** | knowledge, evidence, provenance, retrieval, verification, memory lifecycle | `src/knowledge/` | 8 |
| **Dreaming** | memory maintenance: deterministic upkeep, optional AI-assisted reconciliation | — | 8 (8B–8C) |
| **AI Coop** | tasks, leadership, roles, delegation, guidelines, review, completion verification | `src/working-*.ts`, `src/workstreams.ts` | 9 |
| **Shared control plane** | identity and trust, credentials, authorization, project isolation, capability registry, policy, budgets, events, audit, persistence | partly: `src/messaging/` (principals, grants, integrations, tools), `src/workbench-auth.ts`, `src/registry/`, `src/billing.ts`, `src/operations.ts`, `src/db.ts`, `src/migrations.ts` | grows with 7–9 |
| **Integration** | MCP relay, hooks, native plugins, one adapter per harness | `src/agents/`, `src/messaging/integrations/`, `src/relay/`, `hooks/`, `claude-plugin/`, the installers | all |

**Dependencies run one way:** Experience → feature areas (Messaging, Memory, Dreaming, Coop) → shared control
plane → Integration contracts. Feature areas talk to each other through events and the control plane, never
through each other's tables. The control plane knows no feature's content. Integrations know their harness and
nothing about policy.

The control-plane pieces Stage 7 built still live in `src/messaging/`, where Shared Memory and the task code use them.
Moving them out was planned for when Stage 8 became a second user and hasn't been done.

### Unified Shared Context

*Direction, adopted 2026-12-02. Two domains have a first version with tools of their own:
[Shared Memory](ordinary-mcp-memory.md) and [task records](working-state.md). One common way in is not built.*

Messaging alone doesn't keep several agent sessions consistent. Working on this project showed it: agents relayed
information through the user, a proposed policy value was passed on as approved, agents held different views of
current decisions and status, shared-interface changes tied isolated worktrees together, and every new session
rebuilt its context from conversations and documents.

Agents get one **permission-aware way to read and contribute shared context**, over three domains that stay
logically separate:

| Domain | Holds | Owned by | Developed in |
|---|---|---|---|
| **Shared Knowledge** | facts, evidence, technical discoveries, historical decisions and their rationale, preferences, procedural knowledge, failure knowledge | Shared Memory (with Dreaming) | Stage 8 |
| **Shared Working State** | current objectives, task assignments, ownership, dependencies, blockers, workspace identities, revisions, collaboration progress | AI Coop | Stage 9 |
| **Authoritative Governance State** | approved policies, permissions, revocations, explicit decision status, resource ownership and claims, enforcement-relevant constraints | the shared control plane | grows only when a concrete requirement needs it |

The rules:

- **Each domain keeps its own source of truth and lifecycle.** Unified access means one consistent way in, not
  one database, unrestricted writes or a generic state-management framework.
- **Memory is not authority.** A memory entry describing an approved policy is not an authorization record; only
  the governance state, owned by the control plane, is. Enforcement reads governance state, never knowledge.
- **Proposals never silently become decisions.** An agent's proposal, a reported approval ("the user approved
  this", relayed by another agent) and agreement between agents stay what they are until the user's decision is
  recorded as such. A decision carries an explicit status: **proposed, approved, superseded or revoked**.
- **Every entry keeps** its provenance (who or what contributed it, from which evidence), revision references,
  temporal validity (when it holds) and permission boundaries (who may read and change it).
- Access is permission-aware in every domain: the control plane's authorization (§6) decides what a principal may
  read or contribute, and a role or a domain's content grants nothing (§4).

## 4. Concepts kept apart

For ordinary project knowledge, project enrollment and session authorization are separate owner decisions. A qualified session unit includes the authorized live session and its qualified in-process workers. Each call must be bound to that unit. Its workers share its ordinary scope, aggregate limits, revocation and authorship. Messaging participation and verification use their own authority checks. [D5 decision](adr/0002-ordinary-knowledge-session-unit.md) · [Stage 8 acceptance criteria](stage-8-design.md#6-acceptance-evidence)

[Shared evidence and correction handoffs](memory-lifecycle.md) use explicit links between ordinary publications and the existing role-filtered review history. A retired finding cannot govern task completion or change a permission.

| Concept | Meaning | Example |
|---|---|---|
| **Provider** | who serves the model | Anthropic, OpenAI, DeepSeek |
| **Harness** (`agent` in code) | the program that runs sessions, with its own tools and approvals | Claude Code, Codex |
| **Model** | an **execution attribute** of a turn, never part of identity: one session can switch models, and one harness can use several providers | `claude-opus-…`, `gpt-…` |
| **Session** | one conversation in one harness: the participant in collaboration | `claude:6f0c…` |
| **Principal** | who is acting, as the engine resolved it: the user, an agent session, a system component, or unidentified | `{ kind: "agent-session", … }` |
| **Trust level** | how far an identity rests on evidence: `routing` (asserted), `corroborated` (runtime evidence), `verified` (reserved) | §6 |
| **Capability** | what a harness integration can technically do | `delivery`, `interrupt`, `identity` |
| **Role** | a part in a collaboration (Stage 9) | leader, reviewer |
| **Granted authority** | what the engine lets a principal do, from user grants and policy | send to project B |

The rules that follow:

- **Intelligence isn't authority.** A role never grants privileges. A team leader can plan, delegate, coordinate
  and synthesize, but gains no system privilege from being leader; the engine still enforces permissions,
  budgets, privacy, verification authority and user control for every action.
- **Nothing is tied to a provider.** Roles and leadership attach to sessions the user chooses, never to a
  provider or harness.
- **Policy reads trust and grants, never raw evidence or claims.** Each capability declares the minimum trust it
  needs.
- **Memory isn't authority.** Knowledge about a decision is not the decision: authorization reads only the
  governance state the control plane owns (§3, Unified Shared Context).

## 5. Shared infrastructure

Built for Stage 7 to be reused. Each line names its detailed design.

| Piece | Purpose | Detail |
|---|---|---|
| Principals, evidence, trust | who is calling and how far that's established | [stage-7 §7.1](stage-7-design.md#71-identity-principals-evidence-and-trust) |
| Credentials and audiences | which caller may use which API, with which credential; default deny | [stage-7 §7.11](stage-7-design.md#711-workbench-authentication-and-credentials) |
| Binding and grants | a relay bound to one session, with expiry and revocation | [stage-7 §7.2](stage-7-design.md#72-binding-a-relay-and-grants) |
| Projects | isolation by confirmed repository or registered folder | [stage-7 §7.3](stage-7-design.md#73-projects-and-the-three-authorizations) |
| Integration registry | each harness's capabilities (identity, delivery, interrupt, session source) behind one interface | `src/messaging/integration.ts` |
| Tool registry | agent tools with their required trust; the relay lists what the engine offers | [stage-7 §7.7](stage-7-design.md#77-transport-relay-agent-api-and-tool-registry) |
| Guards and limiters | authorization separate from resources; atomic reservation | [stage-7 §7.5](stage-7-design.md#75-the-dispatch-transaction) |
| Lifecycle events | typed, versioned, carrying actual sender and recipient; consumers never coupled to producers | [stage-7 §7.8](stage-7-design.md#78-lifecycle-events-and-visualization) |
| Journal, audit log, migrations, retention | durable state, who did what, versioned schema, bounded keeping | [stage-7 §7.9](stage-7-design.md#79-persistence-retention-and-purge) |

**Durable state:** the journal (and later the memory store) is the durable record; lifecycle events are
notifications derived from it. A separate durable event store is not part of the architecture until a consumer
demonstrably needs replay.

## 6. Security and trust model

**Who is trusted how.**

- **The user** is the authority. Their actions come only through the workbench, which authenticates them
  ([stage-7 §7.11](stage-7-design.md#711-workbench-authentication-and-credentials)).
- **Agents are semi-trusted.** They follow instructions, including ones injected by content they read, and may
  be wrong or manipulated. An agent with a shell runs as the user.
- **Everything an agent writes is untrusted content:** message text, memory proposals, arguments, titles.
  Nothing an agent writes identifies anyone, grants anything, becomes an event, a card or a delivery state, or
  approves a tool.

**Separate credentials per audience** (default deny; detail in stage-7 §7.11):

| Credential | Lets its holder |
|---|---|
| Workbench key, or a paired browser session | act as the workbench (the user's actions) |
| Hook key | submit a permission request |
| Agent key | ask for a binding |
| Grant | call agent tools as one session, within that session's granted authority |

No credential is derivable from another, none is accepted in another's place, and none is served to a caller
that doesn't already hold its audience's credential.

**Trust levels.** `routing`: the identity is asserted by the client (an id in its environment or its MCP call),
cross-checked against what the engine knows. `corroborated`: the engine derived it from the client's runtime
itself (its process tree, its own session files). `verified`: reserved. **Verified trust needs an explicit threat
model before it's built:** a cryptographic credential alone does not isolate one process from another running
under the same Windows account, which can read the same files and memory. Verified identity must say which
attacker it stops and by what boundary (for example a credential held only by the harness process and released
by the OS to it alone).

**What holds against a process running as the same Windows user** (any agent with a shell): nothing that rests
only on files or memory that user can read. Such a process can read the workbench key, browser cookies, the agent
key and the hook key; read other processes' memory; write to the plugins' channel folders. Credentials keep out
other Windows accounts, web pages and anything without file access; corroboration keeps an honest agent from
being confused about who it is; first-contact approval and project authorization protect against accidents and
confused agents. None of them stops a determined same-account attacker. Stronger isolation needs a boundary the
user's own processes can't cross (another account, an AppContainer, a mandatory-integrity label, OS-mediated
confirmation); each would be one more credential source behind the same audiences. Every stage's design states
its guarantees in these terms.

**Trusted Local Agent for Stages 8 and 9.** The personal, single-owner deployment may opt in a named local installation and configuration for a particular engine. The approved profile covers supported connector routes. Same-account processes, including a manipulated trusted agent, may read or change Connector data and audit history, act as the owner or disclose data off the machine. Agent Connector provides no OS isolation in this profile. Credentials stay outside Shared Memory. Record approved model destinations, transcripts and hooks as recipients; withdrawal governs subsequent disclosures and cannot recall delivered copies. Remote or untrusted agents receive no inherited trust. Stronger isolation requires separate deployment qualification. [ADR 0003](adr/0003-trusted-local-agent-profile.md)

**Ordinary Shared Knowledge.** A fresh authorized session and its qualified workers share one task grant for one enrolled project. Working directory is diagnostic. A move into B keeps the original A scope and can carry A information into work performed in B. The engine filters each source and recipient before returning results and pins evidence at use. On this launcher path, real-data access needs its own qualification and owner approval. [ADR 0004](adr/0004-task-scoped-project-knowledge.md)

**Ordinary MCP sessions.** [ADR 0005](adr/0005-ordinary-mcp-memory.md) supersedes ADR 0004's owner-only gate for ordinary trusted-local sessions. ADR 0004 notes the change: "Each session needs a separate explicit owner decision. Existing private records stay private unless individually published." That is now Manual mode. In Project Trusted mode, [ADR 0006](adr/0006-project-trusted-memory.md) accepts "one explicit owner decision for an integration and its described recipient class across all current and future eligible sessions in this project". Read and Contribute are separate permissions in both modes.

**Guarantees are programmatic.** Enforced guards live in code, not in the policy file; configuration can only
tighten or choose within bounds.

## 7. Extension points

Where future needs plug in without rewriting what exists. Stage requirements themselves are in
[roadmap.md](roadmap.md).

| Need | Where it plugs in |
|---|---|
| Memory tools. Built for ordinary sessions: `project_memory_status`, `_request`, `_search`, `_get` and `_contribute`. Direction: `memory_get_hot`, `memory_report_conflict`, `memory_get_changes` | the tool registry, each with a required trust level; the relay is unchanged |
| Verified identity | a new evidence kind and resolver, with its threat model; policy already reads only `trust` |
| Scopes (project-shared, user-private, agent-private, session-local) and isolation | principals (workspace, project), projects, guards |
| Verification facets and authority | enforced guards on which principal may set which facet; mechanical verifiers as `system` principals |
| Revision-aware evidence | evidence records with workspace and commit or snapshot, command, result, observation time; worktrees may legitimately disagree |
| Frozen hot memory at session start | a `contextInjection` capability per harness (Claude Code, Codex, DeepSeek; Antigravity to probe; Grok by MCP pull only); permissions re-checked whenever a snapshot is served; the revision supplied is recorded, since text sent to a provider can't be recalled |
| Knowing when a snapshot is stale | tool responses carry the project's memory version, so a session calls `memory_get_changes` |
| Event capture | a `capture` capability per harness feeding one ingestion pipeline, which also subscribes to lifecycle events. Delivered agent messages appear in transcripts as user-role entries and are recognized by their journal id and framing, never mistaken for the user's instructions |
| Provenance, history, audit | the audit log and migrations |
| Dreaming | a `system` principal with no more authority than any proposer: its output goes through the ordinary ingestion, validation and privacy boundaries |
| AI Coop tasks | `correlationId` (reserved in Stage 7) → a task model with owner, workspace revision, acceptance criteria, completion evidence |
| Leadership, roles, delegation, review | principals with granted capabilities evaluated by the same guards; messaging for delegation and review; multi-participant exchanges |
| Task, project and team budgets | further `Limiter`s |
| Collaboration visualization | lifecycle event subscribers that compute paths from the current layout |

## 8. Decision records

- Decisions live in the document that owns them: architectural ones here, stage ones in the stage's design
  (Stage 7: its §4 table and §15 history). They aren't copied elsewhere.
- Significant **new** cross-cutting decisions get an ADR in `docs/adr/NNNN-title.md` (context, decision,
  consequences) when one helps; earlier decisions are not backfilled.

## 9. Revision history

- **Revision 1 (2026-12-02).** Created from the Stage 7 design (its background, principles, security model and
  extension points moved here) and the user's architecture revision: the control-plane framing, functional areas,
  concepts kept apart, verified-identity threat model, no separate event store.
- **Revision 2 (2026-12-02).** Unified Shared Context (§3), from the user's architecture direction: three
  domains with separate sources of truth (Shared Knowledge, Shared Working State, Authoritative Governance State);
  memory is not authority; explicit decision status; provenance, revisions, temporal validity and permissions kept.
  Documentation only.
- **Revision 3 (2026-12-24).** Says what exists: Shared Memory for ordinary sessions (ADR 0005, ADR 0006), task
  records and workstreams, the Capability Registry, billing and owner-only operations. Lists the other documents. No
  decision changes. Documentation only.
