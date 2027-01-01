# Grok CLI integration: design and handoff

**Release status, 4 December 2026.** The whoami-only foundation shipped in **v0.5.0** (PR #37, `21b37a5`, from
`codex/grok-foundation`). Stage 7 milestone 4's messaging tools shipped in the same release (PR #39, `d2418c2`), with
default-deny tool authorization. That release exposed only `whoami` for Grok.

**Sender, merged and unreleased.** Grok CLI declares `whoami`, `list_sessions` and `send_message`, and since then also
`publish_plan`, the task tools and `get_guidelines` (`src/messaging/integrations/grok.ts`).
The supervised HTTPS relay discovers these tools from the engine. The project's ordinary messaging grants,
first-contact policy, budgets and revocations apply. Grok has no return channel.

**Live Windows qualification on the sender code at `fcb402b`.** In a disposable project using Grok CLI
1.0.106 and Claude Code 2.1.341, a one-way message reached Claude and its journal entry became
`observed`. The incoming Claude transcript contained the same message ID and marker, and Claude echoed the marker.
In a second trial the engine refused a reply-required send before reserving any exchange allowance or
calling the delivery adapter. The recipient transcript had no matching marker. For a permitted send, a
test observer discarded the first queued response from the engine. The relay retried and received the
same message ID. The observer counted one reservation and one dispatch, the exchange used one unit,
and Claude received the marker once. A fresh MCP call from Grok starts a separate logical send.

Both trials used ordinary foreground sessions, a disposable TLS issuer and disabled first-contact approval
in the isolated test policy. Grok workers and the default first-contact approval prompt were outside this
live run. One early call returned a temporary discovery refusal before the engine indexed the session.
It produced no journaled send. The trial proceeded after discovery completed.

**Live Windows checks on `main` at `4c62e0d` (10 December 2026).** These used Grok CLI 1.0.106, an isolated engine
(its own ports and data folder, default first-contact approval), a throwaway CA and a throwaway Git project.
The user's Grok configuration was restored from the installer's backup afterwards.

- *Session open before installation:* Grok listed only its built-in MCP servers and couldn't find
  `agent_connector` (E6 confirmed on 1.0.106). The §7 criterion that such sessions show "Open a new session" is
  unmet: Agent Connector doesn't build that guidance yet, and the only signal is Grok's own "not found".
- *Native approval:* a fresh TUI starts in Grok's **Auto-review** mode, whose classifier ran `whoami` with no
  prompt (E14). In **Normal** (ask) mode Grok asked first, and the call ran only after **Allow once**.
- *Engine restart:* after the engine was stopped and started again, the same session's next `whoami` bound a
  new grant and returned the same session ID, workspace and routing trust.
- *Process model:* each window was a single `grok.exe` with no child processes, i.e. the shell route (E11).
  At that point the daemon and worker routes were unqualified. See the December 12 follow-up in §7.
- *Configuration rewrite:* switching mode made Grok rewrite `config.toml`. The rewrite kept our server but
  dropped the installer's markers (E15), so `remove` left the entry behind. The installer now recognizes such
  an entry when its installation record vouches for it (§6).
- *First contact:* the user chose not to open a live Codex recipient. A sender-only agent's held first contact,
  its approval (one dispatch, still marked not to reply) and its decline are covered by an automated test in
  `test/messaging-core.test.ts`.

**12 December 2026 (merged as PR #133, `ca8de81`).** The "Open a new session" guidance is built
(§5.4, §7): the installer records when it first wrote its entry, and the workbench shows the guidance under an open
session that predates it. Verified by automated tests; not yet seen live in a Grok TUI.

**Two-way Grok is a separate integration.** Managed Grok Build (`grok-acp`), a session Agent Connector starts and
owns over native ACP, is merged (PR #113, #115, #116) and recorded in
[experiments/grok-acp/README.md](../experiments/grok-acp/README.md). This document stays about the Grok CLI sender.
Nothing here makes an ordinary Grok CLI session a recipient.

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
| **ACP-hosted Grok sessions** | sessions run by `grok agent stdio|serve|leader` for an ACP client | one owned by Agent Connector is the separate **Managed Grok Build** integration (`grok-acp`, [its record](../experiments/grok-acp/README.md)); someone else's ACP-hosted session stays not integrated, and doesn't appear in the open-session registry (§4) |
| **Grok Build** (externally launched host sessions) | sessions the user opens in Grok Build; `meta.json` under `~/.grok/agent-host-daemon/sessions/` | discovered and organized view-only (`grok-build`). No identity, messaging, Team tools or memory. Live conversation blobs stay unread |
| **Grok Build** (SDK, managed, remote) | see the note below | Managed Grok Build (`grok-acp`) is separate. The SDK and remote sessions stay not integrated. The pinned Grok Build 2.0.15 program is what Managed Grok Build runs |
| **Grok Bot** | a separate product with its own cache (`src/agents/grok-bot.ts`) | view-only; its routines and webhooks are a separate future surface |

External sessions keep the first ledger spelling of their UUID so existing placements survive a restart.
If two workspace paths ever claim the same encoded project directory for one session, Connector withholds
that directory's transcript. A move to a distinct directory can still show its own transcript. This check
uses paths observed since discovery and any previous workspace still recorded by an earlier version.
The preview reads complete records from the last 4 MiB and clips long text and tool inputs.
The daemon's measurements appear in session details and count once toward Cursor. Measurements found
only in the alternate `agent-host` store contribute to totals without identifying a daemon or managed chat.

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
| Grok open-session check (G0) | implemented: a registry row counts as open while its pid lives, until the shared process evidence shows the pid is gone or Windows won't report it (another user's process), the process started more than a second after `opened_at`, or its image is neither named `grok(.exe)` nor the configured `AGENT_CONNECTOR_GROK_EXE` (compared by canonical path, resolved in the background; PATH is not searched); then the row is dropped, and it stays hidden while that evidence is refreshed or while a lookup of the same process can't name its image. A new or changed row is shown until its evidence arrives, and also while a lookup fails or times out (a temporary failure, unlike Windows refusing to report that pid). Never waits for a lookup | `grokSessionsPresent()`, `src/live.ts`; rows from `grokActiveEntries()`, `src/agents/grok.ts` |
| Claude Code's equivalent check | implemented **with** a process start-time check against PID reuse | `src/live.ts:40-47` |
| Identity resolver for Grok | implemented, merged (PR #37): routing trust, process and registry evidence | `src/messaging/integrations/grok.ts` |
| Integrations with identity but no delivery | supported by the interface (`identity`, `delivery`, `interrupt` are each optional) | `src/messaging/integration.ts:66-70` |
| Agent API, grants, `whoami` | implemented (milestone 1), stdio relay only | `src/messaging/agent-api.ts`, `grants.ts`, `src/relay/relay.ts` |
| HTTP MCP transport | implemented, merged (PR #37): opt-in supervised HTTPS relay, installation bearer | `src/relay/grok-http.ts`, `grok-tls.ts`, `supervisor.ts`, `src/grok-install.ts` |
| Messaging tools (`list_sessions`, `send_message`) | implemented, merged (milestone 4, PR #39); enabled for Grok in the sender phase (PR #95), one-way only, unreleased | stage-7-design §15; `src/messaging/integrations/grok.ts` |
| Grant lifecycle hardening, canonical workspace identity, durable revocation | implemented, merged (PR #34), released in 0.4.2 | stage-7-design §7.2–§7.3 |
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

**Milestone boundary.** Grok declares `whoami`, `list_sessions` and `send_message` (PR #95). Authorization,
budgets and the journal are the shared Stage 7 ones. The live one-way checks are recorded at the top of this
document; the live checks still open are listed in §7.

## 4. Evidence register

How each finding is known: **R** = reported by Codex (investigation of 2026-12-02, Grok CLI 1.0.98), not
independently reproduced; **I** = confirmed by repository inspection; **D** = supported by Grok's official
documentation (`~/.grok/docs/user-guide/`); **P** = proposed, unimplemented; **F** = failed or unsupported;
**U** = still unverified; **L** = observed live by Claude Code (10 December 2026, Grok CLI 1.0.106).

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
| E11 | Grok has two process models: the shell route (a process per window) and the daemon route (a shared background service). Sessions opened from a terminal on this machine used the shell route: one `grok.exe` per window, no child processes | D; shell route **L**, two local leader windows **L** (§7), cloud worker **U** |
| E12 | Grok also loads MCP servers from Claude's and Cursor's configuration by default | D (`07-mcp-servers.md`, "Compatibility") |
| E13 | Agent Connector's relay connections are attributed to their process with the TCP table (used for Claude Code) | I (`src/messaging/process-tree.ts`) |
| E14 | A TUI session starts in Auto-review mode unless a flag or setting says otherwise. Its classifier ran `whoami` without a prompt; Normal (ask) mode prompted before the call. Whether Auto-review also passes `send_message` wasn't tested. Agent Connector's own policy (first contact, budgets, revocation) applies either way | D (`22-permissions-and-safety.md`); **L** |
| E15 | Changing a setting in the TUI (Shift+Tab saves `[ui] permission_mode`) rewrites `config.toml`: comments are dropped and our block becomes plain `[mcp_servers.agent_connector]` and `[mcp_servers.agent_connector.headers]` tables | **L** |

The probe results establish outgoing HTTP MCP transport. The subsequent connector test in §3 confirms
routing-level binding for two concurrent ordinary TUIs. The session header is client-asserted. Live
Auto-review remains open. Cloud workers are outside the local release scope. See §7 for the local leader check.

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
- The two tested local leader windows had separate registry rows and passed these checks. The shared service
  itself has no session grant. ACP and remote or private worker sessions without a matching local row have no
  eligible CLI route. A worker that presents another window's identity remains outside this qualification.
- View-only presence uses the registry and PID liveness, then drops a row once the shared process evidence
  shows the pid now belongs to a newer process or another executable, or Windows won't report it (G0). The image
  is Grok's when it is named `grok(.exe)` or is the configured executable. A dropped row stays hidden while its
  evidence is refreshed. Presence never waits for a lookup, never resolves paths on the scan itself, and allows a
  second of timestamp grace. Sender eligibility checks the configured process image and creation time
  strictly and independently.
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
| **Capabilities** | what the integration can do | identity: yes; outgoing messaging: yes, in the sender phase (milestone 4's tools exist; Grok must declare them); incoming: no |
| **Authorized** | the requested operation is allowed now | guards at each call |

**New configuration needs a new session** (E6). An integration can declare that installed configuration takes
effect only in sessions opened afterwards; sessions open before installation are shown as such, never closed or
restarted by Agent Connector. *Built for Grok CLI:* `install` records when it first wrote its entry in each Grok
config file (`installedAt` in `grok-installation.json`), keeps that time when it installs over the same entry
(a rewritten one included), and starts a new one for a new URL or after a removal. The integration compares it
with the registry's `opened_at`, and the workbench shows "Open a new session to use Agent Connector" under a
session opened earlier. An installation whose time isn't known (made before this, or with the record gone) says
nothing, and so does an entry taken out of the config by hand while its record remains. Suggested wording: "Open a new session to use Agent Connector", "Awaiting first
connector call", "Outgoing messaging available", "Incoming messaging unavailable".

### 5.5 Sender-only messaging (P)

- A sender-only session may send an authorized one-way message to an eligible recipient.
- **Return channel rule (generic):** a `send_message` with `require_reply: true` is refused **before any budget
  is reserved or anything dispatched** unless the engine can deliver a reply to the sender's own session in that
  exchange (the sender's integration has a working delivery route to it, and the reply would be authorized). The
  rule is a guard in the dispatch transaction (stage-7-design §7.5, approved and built in milestone 3), not a
  Grok exception. The tool contracts Grok's live tests call are in stage-7-design §15 ("Messaging tool contracts
  of milestone 4").
- A recipient's `reply_to` a message from a sender-only session is refused for the same reason.
- The framed message tells the recipient when the sender can't receive replies (P), so agents don't promise one.
- Agent Connector never creates another session to receive a reply.

## 6. Failed or unsupported, kept so they aren't repeated

| Attempt | Result | Decision |
|---|---|---|
| Adding the MCP server to an already-open TUI session | tool not found; handshake failed (E6) | don't pursue hot-loading; support sessions opened after installation |
| `grok mcp doctor` as proof a running session loaded a server | proves only its own process | don't use as evidence |
| ACP-hosted sessions as production participants | absent from the registry (E5) | not eligible; ACP is a future, separately qualified capability |
| Marker comments as the only proof the installer owns its `config.toml` entry | Grok's rewrite drops them (E15); `remove` then left the entry and `status` said "not installed" | `install` also writes an installation record (`grok-installation.json` in the data folder): one entry per Grok config file it installed into, named by its canonical absolute path (another spelling of the same file matches; one relative spelling from two folders doesn't), with the URL. `remove` drops only that file's entry (a home that is gone is removed by its path; one that is absent for now keeps its entry), and the shared credential is discarded only when no installation remains. A record that is there but can't be read stops `install`, `remove` and `rotate` before they change anything; `revoke-credential` still discards the credential. An unmarked entry is adopted only when it has exactly the shape the installer writes (relay URL on a valid port, this data folder's credential file, the session header, nothing else) **and** the record names that file and URL. Then `status` reports it, `remove` takes out its header and assignment lines, keeping comments and a byte-order mark, and `install` restores the markers. An entry of that shape without the record (written by hand, by another data folder, or by an install from before the record existed) is reported with how to remove it by hand; `remove` and `install` refuse and change nothing |

## 7. Acceptance criteria

**A** denotes an automated criterion and **L** a live criterion. The table defines release checks.
Section 3 records what was actually verified, including which HTTP host was used.

| Criterion | Kind |
|---|---|
| Install, then open fresh TUI sessions; sessions open before installation show "Open a new session" — built and covered by automated tests (`test/grok-review.test.ts`, `test/grok.test.ts`); the built workbench displayed the footer for a real pre-installation TUI on December 12 | A, L |
| `whoami` through the real connector from two simultaneous TUI sessions: distinct, correct principals, workspaces and grants | L |
| Concurrent HTTP requests from different sessions stay isolated (no shared current-session state) | A, L |
| Wrong-session and wrong-relay grants refused; an MCP transport session that switches harness session ids is refused and its grant revoked | A |
| Expired and revoked grants refused | A |
| Stale registry entries and an unrelated live process (PID reuse) refused; a process created after `opened_at` refused | A |
| Engine restart: the session rebinds when still eligible | A, L |
| Explicit revocation can't be undone by rebinding | A |
| Requests without the installation credential, with a wrong `Host` or with a foreign `Origin` refused | A |
| Grok's native approval still asks for Agent Connector tools in Normal (ask) mode, unless the user allowed them; Auto-review may pass them (E14) | L |
| One authorized one-way message from Grok to a Claude Code or Codex session | L (after milestone 4) |
| A `require_reply: true` message from Grok refused for lack of a return channel; no dispatch and the exchange budget unchanged | A, L |
| Existing Claude Code and Codex integrations, and workbench replies, unchanged | A, L |

**December 12 follow-up.** A signed 1.0.106 TUI started before installation in a temporary home with a dummy key.
The installer used disposable TLS material. The real registry row passed eligibility and the workbench footer
returned “Open a new session to use Agent Connector · Grok CLI”. A second terminal used a local scripted model for
a generated transcript. The built workbench indexed the transcript and displayed this footer in an isolated Electron window.
The presence check saw the running TUI and excluded two separate fixture rows with live Windows process evidence,
one with an earlier timestamp and one pointing to an unrelated Node process. Actual OS PID recycling was not forced.
The terminal exited cleanly. Its temporary profile, bearer and key were removed.

**Foreground first contact.** Grok CLI 1.0.106 sent a generated one-way message through the real TLS relay to a
separate, pinned Grok Build 2.0.15 process. Each process used a scripted model on localhost. The CLI asked for
native permission. After a one-time grant, Connector held the message under default first-contact policy. The
fixture approved that exact message, which reached queued and then observed. Neither client used hosted inference.

**Shared service (E11, Windows, CLI 1.0.106).** Two terminal windows used `--leader`, the same private
`--leader-socket`, a disposable profile, separate project folders, a process-scoped test CA and a scripted
localhost model. The leader log recorded prompt handling for both session IDs. Both native `whoami` calls through the
HTTPS relay required a one-time choice. Each returned the matching registry ID, ledger workspace and project.
The two identities had routing trust. Rechecking a grant against the other window's header failed, as did
a workspace mismatch. Closing the second window left just the first eligible. Closing the first invalidated
both, and the shared process exited. The check qualifies routing for these local windows only. The header
remains a client assertion. It provides no evidence that a particular worker originated a request.

**Remote workers deferred.** Ordinary local collaboration does not require a cloud worker. Connector has no worker launcher or remote routing grant. Keep worker registration disabled and do not share local relay credentials with workers. The isolated `worker status` reported no worker. On this build `worker start` registers the
machine with Cursor Cloud Agents and can offer a repository for remote work. No machine was registered, no
repository was offered and no job was claimed. A fixture rejects a missing worker ID even when a workspace
is indexed. Require separate approval and a disposable worker environment before testing a real claim.

**Still open.** A hosted Auto-review decision on `send_message` (E14) is also outstanding. One-time choices and local model
responses cannot establish what the hosted classifier would decide.

## 8. Dependencies and coordination with Stage 7

Grok work must not block Stage 7's core milestones, and the shared files below must not be changed by two agents
at once.

| Phase | Delivers | Depends on | Suggested owner |
|---|---|---|---|
| G0 | fix the shared Grok presence check (start time, executable) — done | nothing | Claude Code |
| G1 | HTTP relay transport, installation credential and installer, Grok identity resolver, `whoami` from Grok | PR #34 merged; the approved §5.1 option A; milestone 2's grant lifecycle, canonical workspace identity and durable revocation | Codex (transport, resolver, installer); Claude Code (review of shared changes, security review) |
| G2 | sending from Grok; the return-channel guard | milestones 3–4 (`send_message`, guards, limiters) | Claude Code (guard, in the core); Codex (Grok live tests) |
| G3 | live acceptance (§7) | G1–G2 | Codex runs; Claude Code reviews |

**Shared code touched, and who coordinates it:** `src/messaging/integration.ts` (`CallContext` gains the asserted
header id), `src/messaging/agent-api.ts` (context from HTTP requests), `src/relay/relay.ts` (transport split),
`src/live.ts` and `src/agents/grok.ts` (presence), `src/server-file.ts` or a new file (the HTTP relay's address),
guards (milestone 3). Changes to these go through Claude Code's review on the Stage 7 branch line; Grok-only files
(`src/messaging/integrations/grok.ts`, the Grok installer) are Codex's.

**Branches:** each Grok phase branches from the latest `main` (the foundation merged as PR #37 from
`codex/grok-foundation`); keep Grok commits off the Stage 7 milestone branches; one PR per phase.

## 9. Deferred capabilities

Extension points only; none is part of the sender-only adapter. Each is a separate, independently qualified
capability, not a level.

- **Pull inbox (recipient-scoped):** messages wait in the engine and an active session fetches them with agent
  tools; for harnesses without push delivery. Open questions recorded for later: ownership, fetch-as-delivery,
  acknowledgement (never proof of completion), leases and idempotency, expiry, revocation at fetch, restart
  recovery.
- **Push delivery into Grok sessions:** no documented way exists for an open TUI session.
- **ACP-managed runtime:** sessions Agent Connector owns through `grok agent` (no concurrent writers to a session
  someone else owns); Stage 9 relevance. *Since built as its own integration, Managed Grok Build*
  ([record](../experiments/grok-acp/README.md)); it is how Grok receives, and it isn't part of this adapter.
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

## 11. Independent review and release boundary

Review the net diff with `git diff 87cace7...codex/grok-sender`. The original verified tip is retained at
`codex/grok-pre-m2-0107d2f`. The integration worktree is separate from the active M4 checkout.

**Foundation candidate.** The opt-in supervised relay exposes only `whoami` on the Grok endpoint.
Tool listing and direct tool calls apply the same restriction, so registering the M4 tools in the engine
does not turn on Grok sending. This is transport exposure control. M2 remains responsible for authorization
on every engine call. Default installations without a Grok TLS bearer do not start a listener.

- The Grok adapter implements M2 identity and session eligibility. It uses the shared bounded process
  evidence provider at the strict freshness interval and compares the running image, creation time, registry
  and canonical ledger workspace. M2 places the project, enforces grants and durable access, and maps a
  temporary discovery or provider failure to a retryable refusal. View-only discovery follows main unchanged.
  Trust is routing because the session ID is asserted by the client.
- The user supplies a protected TLS private key and a currently valid certificate covering the IP
  127.0.0.1. The installer and engine take their paths from `AGENT_CONNECTOR_GROK_TLS_CERT` and
  `AGENT_CONNECTOR_GROK_TLS_KEY`. Grok must trust the issuing CA, for example through the process-scoped
  `GROK_EXTRA_CA_BUNDLE`. This extends trust for that Grok process. The installer does not modify the
  system trust store. The listener serves HTTPS only. The installation bearer authenticates the client.
  A separate credential filename isolates old HTTP sessions, including across upgrade and rotation.
- Grok CLI 1.0.98 `mcp doctor` made zero HTTP requests to a disposable TLS listener when configured with
  an unrelated CA. With the issuing CA it sent the expected disposable bearer twice. The probe deliberately
  answered 503 to count requests. This qualifies certificate checking and bearer transmission. The supervised
  relay regression separately exercises MCP, routing, credential rotation, native M2 revocation, concurrent
  grants and restart. The real two-TUI `whoami` qualification in §3 predates the rebase.
- The installer validates TOML, protects unrelated settings and a first-write backup, checks the relay port,
  and serializes edits. An old managed HTTP block can be upgraded or removed. Legacy hashed session denials
  block installation until explicitly reconciled with M2. The installer provides no automatic grant restore.

**PR 37 review disposition.** Each integration can declare the names of its qualified agent tools. Grok
declares only `whoami`. The engine applies the same predicate when listing tools and invoking one using a
bound grant. Pre-bind discovery is scoped by the relay's integration hint; the hint grants no authority.
Older unscoped queries receive the intersection for registered identity integrations. The updated relay
sends its integration on discovery. *Superseded in milestone 4 (PR #39):* tool authorization is default-deny. An
integration with no declaration gets no tools; Claude Code and Codex declare theirs explicitly. A call needs
both the relay's and the principal's integration to declare the tool (stage-7-design §15).

The installer only manages credentials and configuration. The authenticated M2 access control owns durable
session and integration revocation, including ending existing grants before explicit restoration. Grok's
installer never writes to the authorization ledger. The TLS regressions cover substitution on the same
port, unknown certificate, wrong IP, expired leaf, key mismatch, missing TLS settings and a plaintext
listener. Standard CA trust applies across the Grok process. Control of a trusted issuing key or the user's
local security context is outside that boundary.

Two sessions sharing a bearer can assert each other's visible session IDs. The result remains routing trust.
Missing identity metadata cannot bind. A visible Grok session has no delivery adapter. Registry evidence
for authorization is stricter than view-only presence. Installer status is read-only, the first backup and
BOM survive edits, and lock contention or an atomic rename failure can be retried. Child startup errors
go to engine stderr and supervision backs off. Packaged Electron startup remains a separate smoke check;
the qualification above used the native Windows Node engine.

**M3 and M4 handoff.** M3 commit `87cace7` contains the shared return-channel guard. Grok provides no delivery
adapter. A reply-required send must therefore fail upstream of budget reservation. M4's `list_sessions` and
`send_message` are merged (PR #39) in the shared registry and use the engine's normal policy, journal and
idempotency path. **The sender phase:** add them to Grok's declared `tools` in `grok.ts` (and its relay's
exposed list), then verify with disposable sessions:

1. Observe a permitted one-way message in the recipient runtime and correlate it with the engine journal.
2. Request a reply and verify refusal before any budget reservation or dispatch.
3. Retry a send across a lost response and verify one logical message, one reservation and one dispatch.

The full regression run on Windows passed Biome, both TypeScript checks and all 239 tests, with zero skipped. Two fresh TLS-configured TUIs appeared concurrently in the Grok registry and isolated ledger. Both native MCP tool results on the rebased TLS foundation matched the full session ID, workspace and distinct Git project for their respective registry and ledger rows. Each reported routing trust. The engine logged both bindings. The test configurations, bearer and TLS private keys were removed and the isolated listeners stopped.

The ordinary two-TUI binding check passed on the foundation reviewed at `592d996`. The foundation subsequently
merged in PR #37. The live sender results at the top of this document complete these three checks on the development branch.
Keep keys, receipts, session IDs and probe configuration outside the repository.

## Revision history

- **Revision 9 (2026-12-12, Claude Code).** The "Open a new session" guidance is built (§5.4) and its criterion
  moved from unmet to covered by automated tests (§7). §2 and §9 point to Managed Grok Build, the separate two-way
  integration merged on 11 December. The live checks that remain are listed under §7.
- **Revision 8 (2026-12-10, Claude Code).** Live checks on `4c62e0d`: pre-installation session, native approval
  (Auto-review default, E14), engine-restart rebind, shell route (E11). Grok's `config.toml` rewrite (E15) and the
  installer's record-backed recognition of the unmarked entry. The "Open a new session" criterion is kept and
  marked unmet. First contact for a sender-only agent covered by an automated test.
- **Revision 7 (2026-12-10, Claude Code).** G0 done: view-only presence drops registry rows whose pid now
  belongs to a newer process or another executable (a renamed configured executable counts as Grok's), and keeps
  them hidden across evidence refreshes. §3 updated for the merged sender phase (PR #95); the live
  checks still open are listed under §7.
- **Revision 6 (2026-12-02, status update by the Stage 7 core owner).** Foundation merged (PR #37); M4 merged
  with default-deny tool authorization (PR #39); §3's table, §11's catalog default and handoff brought up to
  date. The evidence records are unchanged.
- **Revision 5 (2026-12-02).** Rebased onto merged M2 and M3. Recorded TLS qualification, foundation review boundary, and pending M4 acceptance.
- **Revision 4 (2026-12-02).** Addressed the Grok-specific independent review and recorded the remaining integration and transport security gates.
- **Revision 3 (2026-12-02).** Recorded both live bindings on the supervised relay and closed the two-session acceptance check.
- **Revision 2 (2026-12-02).** Recorded the implementation commits, approved hosting model, automated results and remaining live acceptance check.
- **Revision 1 (2026-12-02).** Created by Claude Code from the user's integration brief and Codex's investigation,
  reconciled with the repository: the presence check confirmed, the `headers_helper` route found in Grok's docs,
  the hosting conflict and the naming question recorded.
