# Muse Code · offline integration

22 December 2026 · Windows · scripted only

Nothing here installs, locates for execution, starts, signs in to or sends a request to Muse Code. No test reads a real profile, credential or session history. Every protocol exchange runs against [a scripted in-memory host](../test/fixtures/muse-peer.ts) that encodes this project's reading of MSP. A passing test shows that Connector handles that reading safely. It shows nothing about a real client.

The earlier research on `origin/codex/muse-m1a-preservation` pinned release 1.4.28. Those pins are stale and are not used. No release, digest, size or version range is a prerequisite for anything below.

## What exists

| Part | File | What it does | Reachable from the engine |
|---|---|---|---|
| Passive adapter | [client-adapters.ts](../src/agents/client-adapters.ts), [native-locations.ts](../src/agents/native-locations.ts) | Channel `muse-native`. Signed-image, x64 and staging file checks under the [shared lifecycle](client-qualification.md). No version contract, so nothing can execute the file. | Yes, as a passive file check only |
| MSP client | [msp-client.ts](../src/msp-client.ts) | Newline-delimited JSON-RPC 2.0 over two streams. Bounded lines, id correlation, notifications, host requests, one close path. | No |
| History | [muse.ts](../src/messaging/integrations/muse.ts) | `museHistory` lists stored sessions and reads committed text through MSP from a supplied host and a required root. `museIntegration` exposes `workbench.list` and `workbench.conversation` only. | No. `workbenchIntegrations` registers it only when given a source, and the engine gives none |
| Session | [muse-session.ts](../src/messaging/integrations/muse-session.ts) | `scriptedMuseSession`. One supervised session in `owner`, `collaboration` or `coding` mode. | No |
| Launcher | [muse-native-session.ts](../src/muse-native-session.ts) | `scriptedMuseSessionLauncher`. The `owner` mode behind the existing `nativeSessionLauncher`. | No |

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

## Known gaps

- **No outbound identity.** No relay binds a tool call to the session, and the research found no trustworthy per-call attribution. The session declares no `identity` and no `tools`. The reply-exchange tests present the session's principal themselves.
- **No process.** There is no launcher for `muse serve`, no environment allowlist, no private data folder, no shutdown or descendant cleanup.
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
7. Design and review process ownership, the environment, the data folder and cleanup before adding an installed transport.
