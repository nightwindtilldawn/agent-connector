# Muse Code · offline integration

22 December 2026 · Windows · scripted only

Nothing here installs, locates for execution, starts, signs in to or sends a request to Muse Code. No test reads a real profile, credential or session history. Every protocol exchange runs against [a scripted in-memory host](../test/fixtures/muse-peer.ts), or against [a local test program](../test/fixtures/native-msp.cs) started as a process, and both encode this project's reading of MSP. A passing test shows that Connector handles that reading safely. It shows nothing about a real client.

The earlier research on `origin/codex/muse-m1a-preservation` pinned release 1.4.28. Those pins are stale and are not used. No release, digest, size or version range is a prerequisite for anything below.

## What exists

| Part | File | What it does | Reachable from the engine |
|---|---|---|---|
| Passive adapter | [client-adapters.ts](../src/agents/client-adapters.ts), [native-locations.ts](../src/agents/native-locations.ts) | Channel `muse-native`. Signed-image, x64 and staging file checks under the [shared lifecycle](client-qualification.md). No version contract, so nothing can execute the file. | Yes, as a passive file check only |
| MSP client | [msp-client.ts](../src/msp-client.ts) | Newline-delimited JSON-RPC 2.0 over two streams. Bounded lines, id correlation, notifications, host requests, one close path. | No |
| History | [muse.ts](../src/messaging/integrations/muse.ts) | `museHistory` lists stored sessions and reads committed text through MSP from a supplied host and a required root. `museIntegration` exposes `workbench.list` and `workbench.conversation` only. | No. `workbenchIntegrations` registers it only when given a source, and the engine gives none |
| Session | [muse-session.ts](../src/messaging/integrations/muse-session.ts) | `scriptedMuseSession`. One supervised session in `owner`, `collaboration` or `coding` mode. | No |
| Launcher | [muse-native-session.ts](../src/muse-native-session.ts) | `musePipeSession` puts the `owner` mode behind the existing `nativeSessionLauncher`, over in-memory pipes (`scriptedMuseSessionLauncher`) or a process. One start timeout covers staging, the process, the handshake and the new session. | No |
| Process | [muse-native-process.ts](../src/muse-native-process.ts) | `museProcessPipes` starts one host in a kill-on-close Windows job with an allowlisted environment and a private data folder. See [Process launcher](#process-launcher). | No |

Both enabling factories refuse a ledger that is not in memory. A [source test](../test/muse-session.test.ts) fails if any engine file imports them.

## Billing

All Muse routes share the billing provider `muse`. Subscription Only stays the default. The launcher declares Provider Managed with owner launch, and opens only after the desktop owner's explicit override for `muse` at the current revision. Subscription Only, Strict and Monitored refuse before any frame is written. An override for another provider does not open Muse, and the Muse override opens nothing else. Removing and restoring the override invalidates a session that was open or opening. The history integration declares no queue, so no owner choice can open a billed route through it.

No included-use proof exists for Muse, so there is no subscription route. Nothing in this work qualifies any billing route on a real account.

## Modes

- **owner**: desktop owner text, streamed agent text, Stop and Close. Any tool item, approval request or other host request closes the session.
- **collaboration**: inbound peer delivery, plus outbound replies only with a test-injected principal and tools. It adds `sessions` and `delivery`, so peers can start turns through Messenger. Edits still close the session.
- **coding**: one announced edit to an existing workspace file for each turn. The owner decides on a permission card. A standing grant is never offered. Whole-list plans are reported to the Run Plan in this mode and in collaboration.

Only the owner mode is reachable through the native launcher. The other two are connected directly to the scripted host in tests. Exposing them through the launcher needs the conversation option that another change is adding to `native-session.ts`. Peer messaging and the reviewed edit stay scripted until an installed transport with identity, sessions, delivery and non-empty tools is separately qualified.

## What is assumed about MSP

Read-only sources: the public SDK documentation for the 1.5 series at <https://meta-models.github.io/muse-code-sdk/1.5/guides/msp-wire/> (envelope and ids, framing and caps), <https://meta-models.github.io/muse-code-sdk/1.5/guides/msp-concepts/approvals/>, and the generated pages for `initialize`, `session/start`, `session/list`, `turn/start`, `turn/cancel`, `turn/completed`, `item/delta`, `Session` and `SessionListResult` under <https://meta-models.github.io/muse-code-sdk/1.5/generated/msp/>. The pages were read through a summarizing fetch tool, so even the items marked documented are second-hand. Items marked assumed come from the stale research or are this project's guess.

| # | Assumption | Basis |
|---|---|---|
| 1 | One UTF-8 JSON object for each line, ended by a line feed. A carriage return before it and empty lines are tolerated. Every frame carries `"jsonrpc":"2.0"`. | Documented |
| 2 | The frame limit is 10 MiB in both directions. Connector closes on a longer line and never writes one. | Documented default. Whether a host can be configured higher is unknown |
| 3 | Client request ids may be integers. Host request ids are positive integers. A result is always an object. Exactly one of `result` and `error`. | Documented |
| 4 | Notifications may carry a top-level `emittedAtMs`. It is ignored. | Documented |
| 5 | `initialize` takes `clientInfo` and is followed by the `initialized` notification. Until then the host rejects other requests. | Documented |
| 6 | The `initialize` result has `schema.fingerprint` as `sha256:` and 64 hex characters, and `museHome` as the data folder. | Assumed from the research fixtures |
| 7 | `session/list` takes `workspaceRoot`, `limit` and `cursor` and returns `sessions` and `nextCursor`. A session has `sessionId`, `workspaceRoot`, `path`, `modelId`, `createdAt`, `updatedAt`, and optional `name`, `title`, `generatedName`, `kind`, `parentSessionId`. | Documented |
| 8 | `session/read` with `excludeItems: false` returns `session` and an `items` array, takes no lease and starts no work. Items have `itemId`, `kind` and `text`, with kinds `userMessage` and `agentMessage` for display. | Assumed |
| 9 | `session/start` accepts a client-minted `sessionId`, `commandId`, `workspaceRoot` and `modelId`, and returns `session` with `activeTurnId: null` and `forkedFrom: null` for a new root. A `session/started` notification may arrive first. | Parameters documented. Result shape assumed |
| 10 | Command and session ids are UUIDv7. | Documented for `commandId`. Assumed for `sessionId` |
| 11 | `turn/start` takes `sessionId`, `commandId` and `input` as `[{ type: "text", text }]`. | Field names documented. The text part shape is assumed |
| 12 | The `turn/start` result has `commandId`, `turnId` and `disposition: "started"` for a fresh turn. Any other disposition closes the session. The result takes effect where its frame stands among the others. An item or approval request that follows an exact acknowledgement is accepted without a `turn/started` notice, and one that precedes both the acknowledgement and the notice closes the session. This holds whether the host sends the frames in one write or several. | Assumed. The result fields are not documented in what was read |
| 13 | `turn/started` carries `sessionId` and `turnId`, and may precede the acknowledgement. It is evidence that the message reached the conversation only once the acknowledgement names the same command and turn as started. Until then the turn keeps its slot, an early approval request is checked in full when it arrives, then held without a card and checked again at the acknowledgement, and a contradicting acknowledgement or a typed error closes the session. | Assumed |
| 14 | `item/started`, `item/updated` and `item/completed` carry `sessionId`, `turnId` and `item` with `itemId` and `kind`. `item/delta` carries `sessionId`, `itemId`, `delta` and an optional `field`, where an absent field means text. Committed `item.text` replaces the streamed text. An item is accepted only for a turn the host has named. An item id, including an edit's, belongs to the turn that opened it and is never reopened, a `turnId` supplied on a delta must name that turn, and nothing more is accepted for a committed item or a reported edit. | `item/delta` documented. The others assumed |
| 15 | Kinds `agentMessage`, `userMessage` and `reasoning` are not tool activity. Every other kind is. | Assumed |
| 16 | `turn/completed` carries `sessionId`, `turnId` and `terminal` as `completed`, `failed` or `cancelled`. | Documented |
| 17 | `turn/cancel` takes `commandId`, `sessionId` and `turnId`. Its acknowledgement is not terminal evidence. | Parameters documented |
| 18 | Every notification carries `sessionId` or a `session` object, and both must name this session when both are present. A private pipe carries one session. | Assumed |
| 19 | The notifications `session/started`, `approval/requested`, `approval/resolved`, `usage/changed` and `turn/modelAttemptStarted` can be ignored. Any other unrecognized notification closes the session, because the names of model, mode and configuration notices are not known. | Assumed. A real host will very likely send notices this rule closes on |
| 20 | `approval/request` is a host request whose response is a receipt. The decision is the separate command `approval/decide` with `sessionId`, `commandId`, `approvalId`, `requirementId` as `{ approvalId, sourceIndex }` and `choiceId`. Its acknowledgement has `status: "accepted"` and `approvalId`. Approvals never expire on the host. | Documented |
| 21 | The request carries `turnId`, `itemId`, a `subject` of `{ kind: "fileAccess", access: "write", path, oldText, newText }` and `choices` of `{ choiceId, kind }` with kinds `allowOnce` and `deny`. | Assumed. Only the five subject kinds and the server-minted menu are documented |
| 22 | An edit is announced as an item of kind `fileChange` with `path`, `oldText`, `newText` and `status: "pending"`, later `completed` or `declined`. | Assumed |
| 23 | `session/todoListChanged` replaces the whole list with `items` of `{ content, status }` and statuses `pending`, `inProgress`, `completed`. | Notification documented in the research. Field names assumed |
| 24 | The default approval mode asks before an edit. Connector sets no approval mode. | Assumed |
| 25 | The Windows binary is `muse.exe`, signed by Meta Platforms, Inc. | Assumed from the research |

## Process launcher

[muse-native-process.ts](../src/muse-native-process.ts) turns the scripted session into one that runs against a started process. It has been run only with [a test program](../test/fixtures/native-msp.cs) that the tests compile, named `fixture.exe`. It reuses the Grok native transport's pieces unchanged: the kill-on-close job helper ([grok-process.ts](../src/grok-process.ts), [grok-loopback.ts](../src/grok-loopback.ts)) and the pinned launch folder ([windows-installation.ts](../src/windows-installation.ts)).

| Concern | What happens |
|---|---|
| Command line | `serve` and nothing else. No model, prompt, flag or path is appended. |
| Environment | Fourteen variables, none inherited: `SystemRoot`, `WINDIR`, `PATH` (System32 only), the home variables (`HOME`, `USERPROFILE`, `HOMEDRIVE`, `HOMEPATH`, `APPDATA`, `LOCALAPPDATA`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`) pointing at the private home, `MUSE_HOME`, and `TEMP` and `TMP` pointing at the launch folder. No API key, endpoint, proxy or billing variable can reach the host. |
| Data folder | `.muse` inside the private home, passed as `MUSE_HOME`. The session refuses a host whose `initialize` result reports any other `museHome`. This selects a profile. It is not filesystem isolation: the process runs as the Windows user. |
| Staging | A fresh launch folder outside the profile and the workspace. The image is copied there, the copy is hashed, and a copy that differs from the measured build is never started. |
| Start | One clock of 20 seconds from the first step to an open session. A host that exits, stays silent, writes a malformed frame or reports another data folder never becomes a session. |
| Exit | Any exit that the owner's Close did not cause closes the session, retires the consent and offers no recovery. |
| Shutdown | Close ends the job, which ends every descendant, and waits for the pipes to close. The launch folder is then removed. If either cannot be confirmed, Close reports that cleanup is unconfirmed and can be retried. |
| Authority | The installation's file identity, the pinned folders, the sign-in marker, the execution profile's evidence, the owner's consent and the `muse` billing override are checked before each step of the start and before each owner message. Losing any of them stops the host. |

### What can start

The fixture kind starts only a file named `fixture.exe` and refuses any approval. The installed kind starts only a file named `muse.exe`, and only with an approval that names the same image path, private home, workspace and build and has not expired. Nothing in the repository creates an approval, calls the installed kind outside [one test](../test/muse-native-process.test.ts) that uses a copy of the test program, or registers either kind in the engine.

File checks, a version result, a signed-out control, evidence for another route and another provider's billing override do not open a launch. The launcher asks the shared execution profile for `create`, `message`, `cancel`, `cleanup` and `billing` evidence on the exact descriptor, and the passive `muse-native` checks are different operations on a different descriptor.

### What still stands between this and an installed client

An installed Muse Code cannot be started by this code as it stands. Three parts are missing, and each needs the owner's authorization before it is written or used:

1. **An account reader.** The shared launcher needs evidence of the signed-in account, its billing workspace and the sign-in generation on every step. Nothing here knows where an installed client keeps that, and nothing may look until the owner authorizes it.
2. **Engine registration.** No launcher is constructed by the engine, and both factories refuse a ledger that is not in memory. Registering an installed launcher changes shared engine files and the shared launcher's rule that an installed transport is a single supervised attempt.
3. **A reviewed approval for the exact installation.** The Registry evidence for the five operations, recorded by a local operator for one measured image, home and workspace, as the [shared lifecycle](client-qualification.md) requires.

### Assumptions about the installed client

| # | Assumption | Basis |
|---|---|---|
| 26 | `muse serve` with no further arguments speaks MSP on its standard input and output. | Documented for the 1.4 series in the research. No flag for a data folder, model or privacy setting is assumed for `serve` |
| 27 | `MUSE_HOME` selects the data folder, and `initialize` reports that folder as `museHome`. | Assumed. If the client ignores the variable, the start is refused |
| 28 | The client is one self-contained image that runs from a copy in another folder. | Assumed. If it needs files beside it, the start fails closed and staging must be redesigned |
| 29 | A key in the environment takes precedence over a stored sign-in, so nothing from the engine's environment may be inherited. | Documented in the research (`META_API_KEY`) |

## Known gaps

- **No outbound identity.** No relay binds a tool call to the session, and the research found no trustworthy per-call attribution. The session declares no `identity` and no `tools`. The reply-exchange tests present the session's principal themselves.
- **The process launcher has only run a test program.** See [Process launcher](#process-launcher) for what it does and what still stands between it and an installed client.
- **A turn without a known id is not cancelled over MSP.** If the session closes before the host names the turn, only tearing down the host ends it. A targetless cancel is never sent.
- **No recovery, resume, queue, steer or replace.** No subagent display. No usage or quota reading.
- **Contributor Mode, telemetry and web access are not handled.** They decide what leaves the computer and must be settled before any real turn.
- **History is a cache.** Rows are stored records, always shown closed and unreachable. A conversation is one read, kept until the session leaves the list or its listed log changes. A read must name the listed session in full, and one that completes after a newer listing is rejected.
- **A session takes 4,096 item ids, then closes.** Every item id the host has used in a session is remembered, text and edit alike, so assumption 14 holds for the whole session and a late delta can never be taken for a new item. Ids are at most 128 characters and a turn opens at most 64 text items, so 4,096 is 64 turns at that maximum. The scripted regressions that reuse an old id open just over 1,000 ids, a quarter of the limit, and ordinary turns open a handful. One test fills the limit on purpose. At 4,096 the next new item closes the session with "The Muse Code session reached its item limit", and work continues in a new session. No id is ever dropped to make room.
- **Frame order decides, not write boundaries.** Every response is applied as its frame is read: `session/start` opens the session, `turn/start` acknowledges or refuses the turn, and the answers to `approval/decide` and `turn/cancel` are judged, each before any later frame. A host request before the session has opened closes it, and a request the session refuses stops everything after it from being interpreted. In the history reader no list or text whose frame follows a host request is used.
- **`readIdentity` stays in `grok-read.ts`.** The session imports the existing workspace-file check from there. Moving it to a shared place is to be coordinated later.

## Before any live use

Each item needs the owner's authorization and its own review. None is implied by this work.

1. Confirm the installed binary's path, signer and product independently. Then run the passive check only.
2. Export the schema from that binary and replace every assumption above with the exported contract. Compare the manifest fingerprint, the exported fingerprint and `initialize.schema.fingerprint`.
3. Record real frames for the handshake, a list, a read, a text turn, a cancel, an approval and a plan in an isolated environment with a synthetic profile, and replay them against this client in place of the scripted host.
4. Enumerate every notification a real host sends, then replace rule 19 with an explicit list.
5. Establish whether `session/list` and `session/read` are free of side effects on a real profile before pointing history at one. Until then history has no source.
6. Qualify a billing route for the exact account, and verify the effective Contributor Mode, before any turn. A working sign-in or handshake settles neither.
7. Review the [process launcher](#process-launcher) against the installed client's real command line, environment and data folder, and complete the three missing parts listed there.
