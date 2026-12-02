# Grok CLI integration: design and handoff

**Revision 4 · December 2, 2026.** Implementation and validation handoff for the local, unmerged
`codex/grok-sender` branch based on Stage 7 commit `93c18f3`. The approved supervised relay is implemented.
Two ordinary TUIs bound successfully on the verified baseline (§3). The branch remains unmerged. Section 11 records the concurrency and installer fixes, the shared-core dependencies, and the open server-authentication finding.

## 1. Objective and scope

Upgrade **Grok CLI** from a view-only integration (sessions, conversations, usage) to a **sender-capable
participant**: a Grok CLI session can identify itself to Agent Connector, and send authorized messages to other
agent sessions. **Receiving is not part of this work**; full two-way communication is not a prerequisite.

The work uses what Stage 7 builds (identity resolvers, grants, the agent API, the tool registry, guards, limiters,
the journal) and adds as little Grok-specific code as possible: an identity resolver, a relay transport that other
harnesses can reuse, and an installer.

Out of scope here (see [§9](#9-deferred-capabilities)): delivery into Grok sessions, pull inboxes, ACP-managed
runtimes, Grok Bot, skills, shared memory, AI Coop.

## 2. The Grok surfaces, kept apart

Each surface is qualified on its own; **no session identifier is assumed to be valid across them**.

| Surface | What it is | Status in Agent Connector |
|---|---|---|
| **Grok CLI** (ordinary TUI sessions) | the `grok` program in a terminal (1.0.98 tested); sessions under `~/.grok/sessions/`, open ones listed in `~/.grok/active_sessions.json` | session discovery and routing-level binding on the integration branch |
| **ACP-hosted Grok sessions** | sessions run by `grok agent stdio|serve|leader` for an ACP client | not integrated; reported not to appear in the open-session registry (§4) |
| **Grok Build** | see the note below | not integrated |
| **Grok Bot** | a separate product with its own cache (`src/agents/grok-bot.ts`) | view-only; its routines and webhooks are a separate future surface |

**Naming conflict to resolve.** Grok's own documentation on this machine calls the `grok` CLI itself "Grok Build"
(`~/.grok/docs/user-guide/01-getting-started.md`: "Grok Build is a terminal-based AI coding assistant"; the
default agent is named `grok-build`). This document follows the user's distinction and treats "Grok Build" (the
SDK, and any hosted or remote sessions) as separate from ordinary Grok CLI TUI sessions until the user confirms
what it refers to. Remote sessions (`grok sessions search` covers local and remote; `--restore-code`) are
unqualified.

## 3. Implementation and validation checkpoint

| Item | Status | Reference |
|---|---|---|
| Grok CLI sessions, conversations, usage, titles | implemented (view-only) | `src/agents/grok.ts` |
| Grok open-session check | implemented: an entry counts as open if its pid is alive. **No start-time or executable check**, so a stale entry whose pid was reused by another program counts as open | `grokOpenSessions()`, `src/agents/grok.ts:146-162`; used by `src/live.ts:105` |
| Claude Code's equivalent check | implemented **with** a process start-time check against PID reuse | `src/live.ts:40-47` |
| Identity resolver for Grok | not implemented | `src/messaging/integrations/` has `claude.ts`, `codex.ts` |
| Integrations with identity but no delivery | supported by the interface (`identity`, `delivery`, `interrupt` are each optional) | `src/messaging/integration.ts:66-70` |
| Agent API, grants, `whoami` | implemented (milestone 1), stdio relay only | `src/messaging/agent-api.ts`, `grants.ts`, `src/relay/relay.ts` |
| HTTP MCP transport | not implemented | — |
| Messaging tools (`list_sessions`, `send_message`) | **not implemented** (Stage 7 milestones 3–4) | stage-7-design §11 |
| Grant lifecycle hardening, canonical workspace identity, durable revocation | **not implemented** (rest of milestone 2) | stage-7-design §7.2–§7.3 |
| Workbench authentication | implemented, merged (PR #34), released in 0.4.2 | stage-7-design §7.11 |

**Automated evidence.** At `02ea318`, `npm run check` passed typechecking and all 186 tests. Coverage includes
concurrent callers, relay crash recovery, grant isolation, credential rotation and removal, explicit denial across
rebinding, and preservation of the idempotency key on a lost relay response.

**Live evidence.** On Grok CLI 1.0.98, both freshly opened disposable TUIs returned distinct routing-level
`whoami` results for their respective workspaces with the earlier in-engine host. The final resolver also
accepted both once ledger discovery caught up. The first supervised run observed only B. In the retest, both sessions were present in the
active registry and isolated ledger before the calls. Each returned its own full session ID and workspace.
The engine logged two distinct routing principals 285 ms apart. Both registry rows were still present at
verification. Cross-grant rejection and revocation are covered by automated tests. The live calls exercised
identity binding only. Both temporary configurations and the installation key were removed and the test
engine and relay stopped.

**Milestone boundary.** The registered agent tool is `whoami`. Production authorization, budgets and the live
one-way `send_message` acceptance check depend on the shared Stage 7 messaging milestones. Branch-level sender
binding is qualified separately from those milestones.

## 4. Evidence register

How each finding is known: **R** = reported by Codex (investigation of 2026-12-02, Grok CLI 1.0.98), not
independently reproduced; **I** = confirmed by repository inspection; **D** = supported by Grok's official
documentation (`~/.grok/docs/user-guide/`); **P** = proposed, unimplemented; **F** = failed or unsupported;
**U** = still unverified.

| # | Finding | Basis |
|---|---|---|
| E1 | An HTTP MCP server can receive the session id in a header: `headers = { "x-mcp-session-id" = "{{session_id}}" }` | D (`07-mcp-servers.md` "Streamable HTTP with Session ID") |
| E2 | Two disposable **ordinary TUI** sessions, open at the same time in different workspaces, each called an HTTP MCP probe; each request's `x-mcp-session-id` matched that session, its workspace and its live Grok process (executable path and process creation time checked); both sessions were in the active registry at once | R |
| E3 | The user's existing, manually opened Grok TUI session also passed discovery and presence checks | R |
| E4 | Three **ACP-hosted** sessions called an HTTP MCP probe: two sessions sent distinct, correct ids; one reloaded in a fresh process kept its id; native **Allow once** produced exactly one tool call per probe; fresh nonces confirmed the tool really ran | R |
| E5 | The ACP-hosted sessions did **not** appear in the active registry during those runs | R; **F** for eligibility |
| E6 | **Hot-loading fails:** an MCP server added while a TUI session was already open wasn't available to it (`Tool not found`; the MCP handshake failed before any call reached the listener). A successful `grok mcp doctor` in another process doesn't show that a running session loaded the server | R; **F** |
| E7 | Connector-level grant behaviour: cross-session and cross-relay grants rejected, independent revocation, idle and absolute expiry, changed identity rejected, rebinding after an engine restart | I (`test/messaging.test.ts`); original baseline; see §3 for subsequent HTTP coverage |
| E8 | The pre-integration Grok open-session check accepted a registry entry whose pid now belongs to an unrelated live process | I (§3) |
| E9 | `headers_helper` runs a command at each connect (and reconnect) to produce request headers, so a credential needn't be written into Grok's config; managed MCP restrictions, and Linux network-restricted sandboxes, stop helpers from running (the server then gets static headers only) | D (`07-mcp-servers.md` "Headers from a command") |
| E10 | A client may choose its own session id (`-s`); generated ids are UUIDv7 | D (`17-sessions.md`) |
| E11 | Grok has two process models: the shell route (a process per window) and the daemon route (a shared background service). Which one the tested sessions used | D; which one: **U** |
| E12 | Grok also loads MCP servers from Claude's and Cursor's configuration by default | D (`07-mcp-servers.md`, "Compatibility") |
| E13 | Agent Connector's relay connections are attributed to their process with the TCP table (used for Claude Code) | I (`src/messaging/process-tree.ts`) |

The probe results establish outgoing HTTP MCP transport. The subsequent connector test in §3 confirms
routing-level binding for two concurrent ordinary TUIs. The session header is client-asserted. Live
authorization of agent-to-agent sends and qualification of the daemon process model remain open.

## 5. Design

### 5.1 Transport: Streamable HTTP MCP at the relay boundary (P)

Grok connects to an HTTP MCP server by URL (E1), so Agent Connector needs an HTTP MCP endpoint. It is built as a
**second transport of the existing relay**, reusable by any harness that speaks HTTP MCP: the tool listing,
forwarding, binding and grant handling stay one implementation shared with the stdio relay; only the transport
differs. No second tool registry, no second messaging engine.

Requirements:

- **Loopback only**: bound to `127.0.0.1`; the `Host` header must name that address and port; a request with an
  `Origin` header is refused unless the origin is allowed (none is, by default), which stops web pages and DNS
  rebinding (as the MCP specification's transport security guidance asks).
- **An installation credential** (P), separate from the workbench's, the hook's and the agent key: a random key
in the data folder created by the installer. Grok reads it through the documented `bearer_token_file`
  setting. Rotation replaces the file; revocation deletes it. Removal also removes the managed config entry.

- **Per-request session context**: each request's `x-mcp-session-id` becomes that request's asserted identity
  (a `CallContext` field). No mutable "current session" anywhere; concurrent requests from different sessions are
  evaluated independently.
- **Three identifiers kept distinct**: the MCP transport session (`Mcp-Session-Id`, the protocol's own header);
  the harness session (`x-mcp-session-id`, Grok's session id); the connector grant. If one MCP transport session
  presents a different harness session id from the one it started with, the call is refused and the grant revoked
  (the same rule as `stillMatches` today).
- The workbench's credentials are never accepted or exposed (stage-7-design §7.11).

**Conflict with an existing decision.** Stage 7 decided "the MCP SDK inside the relay process only; the engine
stays free of it" (stage-7-design §4). A stdio relay is started by each client, but an HTTP endpoint must already
be listening when a Grok session starts. Options, for the user to decide:

| Option | Keeps the decision? | Cost |
|---|---|---|
| **A.** A long-lived relay process in HTTP mode, started and supervised by the engine, on its own fixed loopback port | yes | one more process to supervise; its port must stay stable because Grok's config names the URL |
| **B.** Host the HTTP transport inside the engine with the SDK | no (revises the decision) | simplest process model; the SDK enters the engine |
| **C.** A minimal hand-written Streamable HTTP endpoint in the engine | yes, literally | re-implements protocol details the SDK already handles; most risk |

Decision: **A**. The engine supervises a separate relay on a stable loopback port. The SDK stays inside the relay.

### 5.2 Identity and eligibility (P)

A `grok` integration registers an **identity resolver and nothing else** (no `delivery`, no `interrupt`); the
interface already allows that (§3).

- **Evidence:** the request's `x-mcp-session-id`, as `client-asserted` (routing trust). Grok identity is
  **routing-level**: confirming that a session exists and is open doesn't show that the request came from its
  process, and a client can even choose its own id (E10).
- **Eligibility, checked at bind and again at each call** (cached briefly, bounded):
  1. the session id is in `active_sessions.json`;
  2. its pid is alive **and** is the same process that opened the session: the process's creation time is no
     later than the entry's `opened_at` (a process created afterwards reused the pid); its executable is Grok's;
  3. the entry's workspace, canonicalized (stage-7-design §7.3), matches the session's recorded workspace;
  4. the session is visible and not hidden by the session view;
  5. the user hasn't revoked this session's or Grok's access (§5.3).
  A confirmed identity mismatch invalidates the grant. Missing evidence denies the current call and permits
  a retry with the existing grant. The adapter shares in-flight reads. See §11 for the shared provider dependency.
- **Not eligible by design, for now:** ACP-hosted sessions, which don't appear in the registry (E5); the daemon
  route until it's qualified (E11); remote sessions.
- View-only presence follows the existing registry and PID liveness behavior. Sender eligibility checks the
  process image and creation time independently.
- **A possible later upgrade, unqualified (U):** attributing the HTTP connection to its process through the TCP
  table (E13) and matching it with the registry's pid would make Grok identity *corroborated* on the shell
  route. It depends on the relay reporting the client connection's port to the engine, which the engine would
  then have to trust (stage-7-design §13, assumption 4). Not assumed; to qualify separately.

### 5.3 Authorization (P)

Everything is reused: grants (with milestone 2's lifecycle), trust requirements, project boundaries,
directions and pair approvals, budgets and rate, the journal and audit log, the messaging tools. Grok's native
tool approvals stay in force: an Agent Connector tool call from Grok is approved (or not) in Grok like any MCP
tool (E4).

**Expiry is not revocation.** A grant that expires (idle or absolute), or is lost on an engine restart, is
replaced by binding again, which re-runs every check. A **user's revocation** (of a session's, or of Grok's,
agent access) is recorded durably and checked at bind, so rebinding can't restore what the user withdrew until
the user restores it. This is a generic messaging rule; stage-7-design §7.2 lists the revocations, and milestone
2 must make them durable.

### 5.4 Integration lifecycle (P)

Tracked separately, never collapsed into one "connected" flag (a generic model, for every integration):

| State | Meaning | Grok CLI source |
|---|---|---|
| **Installed** | a valid configuration exists | the Grok config entry and installation key are present |
| **Present** | a runtime session is detected and eligible | §5.2 checks |
| **Bound** | the engine holds a live grant for it | grants |
| **Capabilities** | what the integration can do | identity: yes; outgoing messaging: yes (once milestone 4's tools exist); incoming: no |
| **Authorized** | the requested operation is allowed now | guards at each call |

**New configuration needs a new session** (E6). An integration can declare that installed configuration takes
effect only in sessions opened afterwards; sessions open before installation are shown as such, never closed or
restarted by Agent Connector. Suggested wording: "Open a new session to use Agent Connector", "Awaiting first
connector call", "Outgoing messaging available", "Incoming messaging unavailable".

### 5.5 Sender-only messaging (P)

- A sender-only session may send an authorized one-way message to an eligible recipient.
- **Return channel rule (generic):** a `send_message` with `require_reply: true` is refused **before any budget
  is reserved or anything dispatched** unless the engine can deliver a reply to the sender's own session in that
  exchange (the sender's integration has a working delivery route to it, and the reply would be authorized). The
  rule is a guard in the dispatch transaction (proposed row in stage-7-design §7.5), not a Grok exception.
- A recipient's `reply_to` a message from a sender-only session is refused for the same reason.
- The framed message tells the recipient when the sender can't receive replies (P), so agents don't promise one.
- Agent Connector never creates another session to receive a reply.

## 6. Failed or unsupported, kept so they aren't repeated

| Attempt | Result | Decision |
|---|---|---|
| Adding the MCP server to an already-open TUI session | tool not found; handshake failed (E6) | don't pursue hot-loading; support sessions opened after installation |
| `grok mcp doctor` as proof a running session loaded a server | proves only its own process | don't use as evidence |
| ACP-hosted sessions as production participants | absent from the registry (E5) | not eligible; ACP is a future, separately qualified capability |

## 7. Acceptance criteria

**A** denotes an automated criterion and **L** a live criterion. The table defines release checks.
Section 3 records what was actually verified, including which HTTP host was used.

| Criterion | Kind |
|---|---|
| Install, then open fresh TUI sessions; sessions open before installation show "Open a new session" | L |
| `whoami` through the real connector from two simultaneous TUI sessions: distinct, correct principals, workspaces and grants | L |
| Concurrent HTTP requests from different sessions stay isolated (no shared current-session state) | A, L |
| Wrong-session and wrong-relay grants refused; an MCP transport session that switches harness session ids is refused and its grant revoked | A |
| Expired and revoked grants refused | A |
| Stale registry entries and an unrelated live process (PID reuse) refused; a process created after `opened_at` refused | A |
| Engine restart: the session rebinds when still eligible | A, L |
| Explicit revocation can't be undone by rebinding | A |
| Requests without the installation credential, with a wrong `Host` or with a foreign `Origin` refused | A |
| Grok's native approval still asks for Agent Connector tools (unless the user allowed them) | L |
| One authorized one-way message from Grok to a Claude Code or Codex session | L (after milestone 4) |
| A `require_reply: true` message from Grok refused for lack of a return channel; no dispatch and the exchange budget unchanged | A, L |
| Existing Claude Code and Codex integrations, and workbench replies, unchanged | A, L |

## 8. Dependencies and coordination with Stage 7

Grok work must not block Stage 7's core milestones, and the shared files below must not be changed by two agents
at once.

| Phase | Delivers | Depends on | Suggested owner |
|---|---|---|---|
| G0 | fix the shared Grok presence check (start time, executable) | nothing | Codex |
| G1 | HTTP relay transport, installation credential and installer, Grok identity resolver, `whoami` from Grok | PR #34 merged; the approved §5.1 option A; milestone 2's grant lifecycle, canonical workspace identity and durable revocation | Codex (transport, resolver, installer); Claude Code (review of shared changes, security review) |
| G2 | sending from Grok; the return-channel guard | milestones 3–4 (`send_message`, guards, limiters) | Claude Code (guard, in the core); Codex (Grok live tests) |
| G3 | live acceptance (§7) | G1–G2 | Codex runs; Claude Code reviews |

**Shared code touched, and who coordinates it:** `src/messaging/integration.ts` (`CallContext` gains the asserted
header id), `src/messaging/agent-api.ts` (context from HTTP requests), `src/relay/relay.ts` (transport split),
`src/live.ts` and `src/agents/grok.ts` (presence), `src/server-file.ts` or a new file (the HTTP relay's address),
guards (milestone 3). Changes to these go through Claude Code's review on the Stage 7 branch line; Grok-only files
(`src/messaging/integrations/grok.ts`, the Grok installer) are Codex's.

**Branches:** rebase `codex/grok-sender` on `stage7-m2` (or `main` once PR #34 merges) before starting; keep
Grok commits off `stage7-m2`; one PR per phase.

## 9. Deferred capabilities

Extension points only; none is part of the sender-only adapter. Each is a separate, independently qualified
capability, not a level.

- **Pull inbox (recipient-scoped):** messages wait in the engine and an active session fetches them with agent
  tools; for harnesses without push delivery. Open questions recorded for later: ownership, fetch-as-delivery,
  acknowledgement (never proof of completion), leases and idempotency, expiry, revocation at fetch, restart
  recovery.
- **Push delivery into Grok sessions:** no documented way exists for an open TUI session.
- **ACP-managed runtime:** sessions Agent Connector owns through `grok agent` (no concurrent writers to a session
  someone else owns); Stage 9 relevance.
- **Grok Build SDK**, **Grok Bot** routines and webhooks: separate surfaces (§2).
- **An Agent Connector participation skill:** guidance for discovery, sending, replying, inboxes and memory. It may
  guide; it never owns routing, authorization, budgets or verification.
- **Shared memory access** (Stage 8) and **capability-aware AI Coop participation** (Stage 9).

## 10. Conflicts with existing documents

| Conflict | Where | Status |
|---|---|---|
| HTTP hosting vs "SDK in the relay only" | stage-7-design §4 | option A approved (§5.1) |
| "Grok Build" naming | Grok's docs vs the user's distinction | for the user (§2) |
| Grok CLI version: stage-7-design §5 checked 1.0.92; investigation used 1.0.98 | stage-7-design §5 | noted; §5's table describes 1.0.92 |
| The return-channel rule is new for every sender | stage-7-design §7.5 | approved; built in the core in milestone 3 (PR #36), contract in stage-7-design §15 |

## 11. Independent review and remaining acceptance

The independent-review preparation run passed Biome, both TypeScript checks and all 186 tests (zero skipped).

Review the complete change with `git diff 93c18f3...codex/grok-sender` and run `npm run check` in the
isolated worktree. The remote `stage7-m2` tip matched the branch base `93c18f3` on December 2, 2026.
M2 supplies the authenticated workbench boundary and separate engine agent credential (implementation
`0dcc175`, security fixes `8b79af7`). The Grok installer adds an installation credential for the loopback
listener. The relay uses the shared M2 agent API and session grants when forwarding calls.

### Accepted review findings and open release gates

- The adapter shares in-flight process reads by PID and bounds concurrent independent lookups. Each caller
  rereads its registry row and checks the ledger after the lookup. A full wait queue, incomplete registry,
  delayed ledger or failed inspection denies this attempt with a retry diagnostic. Under the current boolean
  contract the adapter throws for unavailable evidence so the engine does not take its mismatch/revoke path.
  Claude Code owns the typed match / mismatch / temporarily unavailable contract and the shared process
  evidence provider. At rebase, map unavailable to the core retry outcome (including backoff) and replace the
  adapter's local lookup scheduler with the shared provider when it provides equivalent guarantees.
  The in-progress M2 checkout already awaits `stillMatches` and requires `sessions.eligibility`; both
  interfaces still need a distinct retry outcome. Grok's session source must implement the merged interface
  before activation. Returning false for a provider timeout would discard valid authorization.
- Sender qualification compares the canonical running image to the engine-configured executable or its PATH
  resolution and checks the process start time. View-only discovery uses registry presence and PID liveness.
  Neither check authenticates a session-specific HTTP sender. Trust remains routing.
- The installation bearer authenticates the client. Plain HTTP does not authenticate the server before Grok
  sends the bearer. Host and Origin checks protect the intended listener only. A port-ownership check samples
  a moment in time and cannot authenticate the connection on which Grok sends the request. Supervisor
  restart, port randomization and rotation do not close that gap. The installed Grok MCP guide shows HTTPS
  URLs. The config reference mentions a process-wide extra CA bundle in its request-compression section.
  Neither reference establishes per-server pinning or which trust roots the MCP client uses. Local
  certificate provisioning and certificate rejection in the installed MCP client remain unqualified.
  Keep production installation blocked until a supported authenticated endpoint is verified, including a
  negative test that Grok refuses an untrusted listener before sending its credential. Use disposable keys only.
- The installer validates existing and proposed TOML, refuses ambiguous or edited managed blocks, preserves
  a first-write backup, and uses SQLite transaction locks scoped to the data and configuration directories.
  The OS releases these locks on exit. Use one installer version at a time during upgrade.
- The review revision passed both TypeScript checks and all 189 tests with zero skips. Regression tests exercise twelve overlapping HTTP calls with existing grants, recovery from an unreadable
  registry without issuing a new grant, and twelve independent slow process lookups. The earlier two-TUI
  results apply to the preserved baseline. Repeat the live acceptance check after shared-core integration.
  Milestone 3 retains idempotency and return-channel enforcement.

### Ownership and rebase gate

Claude Code owns persistent revocation, grants, identity contracts, per-call eligibility, project identity,
and authorization. Shared core edits on the Grok branch are paused. The Grok integration owns the HTTP MCP
transport, Grok adapter, installation credential lifecycle, and integration tests.

After Milestone 2 merges, retain a reference to the verified implementation at `77840f9` before rebasing
onto the merged core. Use the following checks to reconcile the existing commits:

- Replace overlapping session-denial storage, bind and invoke checks, and identity contract changes with
  the shared equivalents. Verify that explicit denial survives restart and prevents automatic rebinding.
- Connect the adapter's registry, process and workspace evidence to the shared per-call eligibility contract.
  Confirm how the core resolves project identity from that evidence and accepts a routing-trust principal.
  Record any missing hook or incompatible contract here for Claude Code to resolve.
- Retain the supervised HTTP listener, installation credential checks, shared forwarding path and the Grok
  integration registration. Port the isolation, expiry, revocation, retry and transport regression tests to
  the merged interfaces and rerun the two-session binding check after rebasing.
- Coordinate the generic return-channel check in the existing `messenger.ts` diff with Claude Code for
  Milestone 3. The Grok adapter declares its sender-only capabilities. Milestone 3 owns the decision about
  whether a sender has an authorized return channel and the ordering before dispatch and budget reservation.

Once the shared send tool, authorization and budgets are available, use disposable sessions to verify an
authorized one-way send through Grok and confirm delivery from recipient-side evidence. Verify that a
reply-required send from the same sender is refused before dispatch or budget reservation and that retrying
a send with the same idempotency key creates only one message. These live messaging checks remain pending.

Keep out of this document and the repository: credentials, probe configurations, session ids, receipts and other
machine-specific identifiers.

## Revision history

- **Revision 4 (2026-12-02).** Addressed the Grok-specific independent review and recorded the remaining integration and transport security gates.
- **Revision 3 (2026-12-02).** Recorded both live bindings on the supervised relay and closed the two-session acceptance check.
- **Revision 2 (2026-12-02).** Recorded the implementation commits, approved hosting model, automated results and remaining live acceptance check.
- **Revision 1 (2026-12-02).** Created by Claude Code from the user's integration brief and Codex's investigation,
  reconciled with the repository: the presence check confirmed, the `headers_helper` route found in Grok's docs,
  the hosting conflict and the naming question recorded.
