# Muse Code

See [Settings → Integrations](agent-settings.md) for the managed ACP setup. The interface works without a subscription. A private client and a successful sign-in alone do not qualify a model for Team. The older scripted MSP session path stays disconnected. The notes below describe that earlier experiment.

## Offline integration

22 December 2026 · Windows · scripted only

Nothing here installs, locates for execution, starts, signs in to or sends a request to Muse Code. No test reads a real profile, credential or session history. Every protocol exchange runs against [a scripted in-memory host](../test/fixtures/muse-peer.ts), or against [a local test program](../test/fixtures/native-msp.cs) started as a process, and both encode this project's reading of MSP. A passing test shows that Connector handles that reading safely. It shows nothing about a real client.

The earlier research on `origin/codex/muse-m1a-preservation` pinned release 1.4.28. Those pins are stale and are not used. No release, digest, size or version range is a prerequisite for anything below.

## What exists

| Part | File | What it does | Reachable from the engine |
|---|---|---|---|
| Passive adapter | [client-adapters.ts](../src/agents/client-adapters.ts), [native-locations.ts](../src/agents/native-locations.ts) | Channel `muse-native`. Signed-image, x64 and staging file checks under the [shared lifecycle](client-qualification.md). No version contract, so nothing can execute the file. See [Installation](#installation). | Yes, as a passive file check only |
| MSP client | [msp-client.ts](../src/msp-client.ts) | Newline-delimited JSON-RPC 2.0 over two streams. Bounded lines, id correlation, notifications, host requests, one close path. | No |
| History | [muse.ts](../src/messaging/integrations/muse.ts) | `museHistory` lists stored sessions and reads committed text through MSP from a supplied host and a required root. `museIntegration` exposes `workbench.list` and `workbench.conversation` only. | No. `workbenchIntegrations` registers it only when given a source, and the engine gives none |
| Session | [muse-session.ts](../src/messaging/integrations/muse-session.ts) | `scriptedMuseSession`. One supervised session in `owner`, `collaboration` or `coding` mode. The host's account reading must match the owner-stated account before a session is created. Every host notification is placed by [an explicit list](#notifications). | No |
| Launcher | [muse-native-session.ts](../src/muse-native-session.ts) | `musePipeSession` puts the `owner` mode behind the existing `nativeSessionLauncher`, over in-memory pipes (`scriptedMuseSessionLauncher`) or a process. `museAdapter` is the adapter it hands to that launcher. One start timeout covers staging, the process, the handshake and the new session, and the launcher's prompt window is the turn limit. | No |
| Process | [muse-native-process.ts](../src/muse-native-process.ts) | `museProcessPipes` starts one host in a kill-on-close Windows job with an allowlisted environment and a private data folder. See [Process launcher](#process-launcher). | No |
| Measurement | [muse-installation.ts](../src/muse-installation.ts) | `measureMuseInstallation` verifies a signed image without executing it and returns the path, the SHA-256 and a check that the file, its folder, the home and the workspace are still the ones measured. It grants nothing. | No |

Both enabling factories refuse a ledger that is not in memory. A [source test](../test/muse-session.test.ts) fails if any engine file imports them, the process transport or the measurement.

## Billing

All Muse routes share the billing provider `muse`. Subscription Only stays the default. The launcher declares Provider Managed with owner launch, and opens only after the desktop owner's explicit override for `muse` at the current revision. Subscription Only, Strict and Monitored refuse before any frame is written. An override for another provider does not open Muse, and the Muse override opens nothing else. Removing and restoring the override invalidates a session that was open or opening. The history integration declares no queue, so no owner choice can open a billed route through it.

No included-use proof exists for Muse, so there is no subscription route. Nothing in this work qualifies any billing route on a real account.

## Modes

- **owner**: desktop owner text, streamed agent text, Stop and Close. Any tool item, approval request, approval notice or other host request closes the session.
- **collaboration**: inbound peer delivery, plus outbound replies only with a test-injected principal and tools. It adds `sessions` and `delivery`, so peers can start turns through Messenger. Edits still close the session.
- **coding**: changes to ordinary workspace files, new ones included. Each one is a permission card with the tool's name and its complete arguments. The host sends no separate before and after. A standing grant is never offered. Requests made together get one card after another. While an approved change to a file is still running, Connector cannot tell another change to that file apart. Once it ends, any further change that was not approved closes the session. Only ordinary workspace reads using `read_file` or `search_files` can receive automatic approval. Each approval ID belongs to one request for the session. The argument path must match the file named in the request, and an edit must still be eligible when the owner approves it. If Stop is refused, waiting requests resume in order. Matching file sizes and timestamps alone are insufficient. Connector also compares a local digest of the eligible file before approval and when checking for unexplained changes. It keeps no file contents in the approval record. Shell commands, network access and every other request are declined, and the turn goes on. Whole-list plans are reported to the Run Plan in this mode and in collaboration.

Only the owner mode is reachable through the native launcher. The other two are connected directly to the scripted host in tests. The launcher's `conversation` option could expose them. Muse does not use it yet. Peer messaging and the reviewed edit stay scripted until an installed transport with identity, sessions, delivery and non-empty tools is separately qualified.

## What is assumed about MSP

Read-only sources: the public SDK documentation for the 1.5 series at <https://meta-models.github.io/muse-code-sdk/1.5/guides/msp-wire/> (envelope and ids, framing and caps), <https://meta-models.github.io/muse-code-sdk/1.5/guides/msp-concepts/approvals/>, and the generated pages for `initialize`, `session/start`, `session/list`, `turn/start`, `turn/cancel`, `turn/completed`, `item/delta`, `Session` and `SessionListResult` under <https://meta-models.github.io/muse-code-sdk/1.5/generated/msp/>. The pages were read through a summarizing fetch tool, so even the items marked documented are second-hand. Items marked assumed come from the stale research or are this project's guess.

| # | Assumption | Basis |
|---|---|---|
| 1 | One UTF-8 JSON object for each line, ended by a line feed. A carriage return before it and empty lines are tolerated. Every frame carries `"jsonrpc":"2.0"`. | Documented |
| 2 | The frame limit is 10 MiB in both directions. Connector closes on a longer line and never writes one. | Documented default. Whether a host can be configured higher is unknown |
| 3 | Client request ids may be integers. Host request ids are positive integers. A result is always an object. Exactly one of `result` and `error`. | Documented |
| 4 | Notifications may carry a top-level `emittedAtMs`. It is ignored. | Documented |
| 5 | `initialize` takes `clientInfo` and is followed by the `initialized` notification. Until then the host rejects other requests. | Documented |
| 6 | The `initialize` result has `schema.fingerprint` as `sha256:` and 64 hex characters, and `museHome` as the data folder. | `museHome` and `schema` are documented as required fields. The fingerprint's format is assumed |
| 7 | `session/list` takes `workspaceRoot`, `limit` and `cursor` and returns `sessions` and `nextCursor`. A session has `sessionId`, `workspaceRoot`, `path`, `modelId`, `createdAt`, `updatedAt`, and optional `name`, `title`, `generatedName`, `kind`, `parentSessionId`. | Documented |
| 8 | `session/read` with `excludeItems: false` returns `session` and an `items` array, takes no lease and starts no work. Items have `itemId`, `kind` and `text`, with kinds `userMessage` and `agentMessage` for display. | Assumed |
| 9 | `session/start` accepts a client-minted `sessionId`, `commandId`, `workspaceRoot`, `modelId` and `approvalMode`, and returns `session` with `activeTurnId: null` and `forkedFrom: null` for a new root. A `session/started` notification may arrive first. It is sent only after the account reading of assumption 30 matched. | Parameters documented. Result shape assumed |
| 10 | Command and session ids are UUIDv7. | Documented for `commandId`. Assumed for `sessionId` |
| 11 | `turn/start` takes `sessionId`, `commandId` and `input` as `[{ type: "text", text }]`. | Field names documented. The text part shape is assumed |
| 12 | The `turn/start` result has `commandId`, `turnId` and `disposition: "started"` for a fresh turn. Any other disposition closes the session. The result takes effect where its frame stands among the others. An item or approval request that follows an exact acknowledgement is accepted without a `turn/started` notice, and one that precedes both the acknowledgement and the notice closes the session. This holds whether the host sends the frames in one write or several. | Assumed. The result fields are not documented in what was read |
| 13 | `turn/started` carries `sessionId` and `turnId`, and may precede the acknowledgement. It is evidence that the message reached the conversation only once the acknowledgement names the same command and turn as started. Until then the turn keeps its slot, an early approval request is checked in full when it arrives, then held without a card and checked again at the acknowledgement, and a contradicting acknowledgement or a typed error closes the session. | Assumed |
| 14 | `item/started`, `item/updated` and `item/completed` carry `sessionId`, `turnId` and `item` with `itemId` and `kind`. `item/delta` carries `sessionId`, `itemId`, `delta` and an optional `field`, where an absent field means text. Committed `item.text` replaces the streamed text. An item is accepted only for a turn the host has named. An item id, including an edit's, belongs to the turn that opened it and is never reopened, a `turnId` supplied on a delta must name that turn, and nothing more is accepted for a committed item or a reported edit. | `item/delta` documented. The others assumed |
| 15 | Kinds `agentMessage`, `userMessage` and `reasoning` are not tool activity. Every other kind is. | Assumed |
| 16 | `turn/completed` carries `sessionId`, `turnId` and `terminal` as `completed`, `failed` or `cancelled`. | Documented |
| 17 | `turn/cancel` takes `commandId`, `sessionId` and `turnId`. Its acknowledgement is not terminal evidence. | Parameters documented |
| 18 | Every notification the session acts on or ignores carries `sessionId` or a `session` object, and both must name this session when both are present. A private pipe carries one session. `usage/changed` alone may name no session, because subscription usage belongs to the host. A closing notice closes the session whichever session it names. | Assumed. `account/changed` is documented as carrying the account state only, so not every notice names a session. That `usage/changed` names none is a guess |
| 19 | Six notifications carry status or usage only and are ignored. Every other name closes the session. See [Notifications](#notifications). | The names are from the 1.5 reference. What each carries is judged from its name: no notification page except `item/delta`, `turn/completed` and `turn/toolBatchSubmitted` was read |
| 20 | `approval/request` is a host request whose response is a receipt. The decision is the separate command `approval/decide` with `sessionId`, `commandId`, `approvalId`, `requirementId` as `{ approvalId, sourceIndex }` and `choiceId`. Its acknowledgement has `status: "accepted"`, `approvalId` and `terminal`. Approvals never expire on the host. | Documented. That `terminal` is `true` after a file approval is assumed: `false` means that more stages follow, which Connector does not support, and closes the session |
| 21 | The request carries `turnId`, `itemId`, `toolName`, `rawArgs`, `subject`, `availableChoices` and `currentRequirementId`. A file subject is `{ kind: "fileAccess", access: "read" or "write", path }`, with a path relative to the workspace when it is inside. Each choice has `choiceId`, `label`, `decision` and `scope`. Connector picks only `approved` or `denied` with scope `once`. | Documented, read from the published 1.5 schema on 24 December 2026. That `rawArgs` equals the item's `args`, and that `sourceIndex` is 0 for every request except a shell command, are assumed. A difference closes the session, also for a shell command with a later stage |
| 22 | A tool call is an item of kind `toolCall` with `tool`, `args` as the model wrote them, and status `inProgress`, later `completed`, `failed`, `cancelled`, `rejected` or `timedOut`. `inProgress` does not show that the tool ran. `completed` without a decision closes the session, except for `read_file` on an ordinary workspace file. | Documented. The tool names and the single `path` argument used here are assumptions to check against a real client |
| 23 | `session/todoListChanged` replaces the whole list with `items` of `{ content, status }` and statuses `pending`, `inProgress`, `completed`. | Notification documented in the research. Field names assumed |
| 24 | Connector names the approval mode: `promptUnmatched` for coding, `denyUnmatched` for the other modes. A rule the owner saved in the client can still allow an action, which is why an unasked completion closes the session. | Mode names documented. Their exact effect on edits and reads needs a live check |
| 25 | The Windows binary is `muse.exe`, signed by Meta Platforms, Inc. | Assumed from the research |

### Notifications

Every name is placed by an explicit list in [muse-session.ts](../src/messaging/integrations/muse-session.ts), and [the tests](../test/muse-notices.test.ts) keep their own copy of the reference list. The 1.5 reference is said to list 85 notifications. The fetch tool returned 78 names, so seven are unknown here and fall under the last row.

| Disposition | Names | Why |
|---|---|---|
| Turn protocol | `turn/started`, `turn/completed`, `item/started`, `item/updated`, `item/delta`, `item/completed`, `session/todoListChanged` | Rules 12 to 16 and 23. A plan list is used in the collaboration and coding modes and dropped in the owner mode. |
| Ignored | `session/started`, `session/statusChanged`, `session/tokenUsage`, `session/contextUsage`, `usage/changed`, `turn/modelAttemptStarted` | Status or usage. Nothing is read from them, nothing is shown, and no later check is relaxed. A supplied session id or session object must still name this session, model and workspace. |
| Closes: account | `account/changed`, `account/loginCompleted` | The account the owner approved may no longer be the one in effect. |
| Closes: approvals and permissions | `approval/requested`, `approval/resolved`, `approval/reviewing`, `approval/updated`, `admission/requested`, `admission/resolved`, `session/approvalModeChanged`, `session/permissionProfileChanged`, `session/rulesChanged` | The coding mode ignores the first two, because it decides approvals itself through `approval/request` and `approval/decide`. The owner and collaboration modes close on all nine. |
| Closes: tools, plugins and extensions | `turn/toolBatchSubmitted`, `backgroundTerminal/inboxItemDrained`, `computerUse/activity`, `computerUse/preview/frame`, `computerUseSetup/changed`, `cua/lockChanged`, `mcpServer/forfeited`, `mcpServer/oauthLoginCompleted`, `monitor/inboxItemAdmitted`, `monitor/inboxItemDrained`, `monitor/inboxItemVoided`, `plugin/changed`, `plugin/marketplaceChanged`, `plugin/removed`, `plugin/replyCallEnded`, `plugin/replyCallStarted`, `pluginData/changed`, `session/runningHooksChanged`, `skill/changed` | A text session uses no tool. |
| Closes: the session itself | `session/modelChanged`, `session/modelFallbackChanged`, `session/modelRouteUnserved`, `session/reasoningEffortChanged`, `session/activationChanged`, `session/branchChanged`, `session/driveChanged`, `session/goalChanged`, `session/nameChanged`, `session/listChanged`, `session/closed`, `session/leaveCompleted` | The session's model, route, holder, name or existence changed, or another session appeared. |
| Closes: outside a text session | `turn/foregroundCompleted`, `turn/modelRetryScheduled`, `turn/retryScheduled`, `turn/retracted`, `turn/unqueued`, `model/completed`, `recap/completed`, `userInput/engaged`, `userInput/requested`, `userInput/settled`, `peer/inboxItemDrained`, `peer/settlementsChanged`, `feedback/solicited`, `journal/confirmThrough`, `log/gap`, `log/physicalLine`, `log/physicalReset`, `log/record`, `view/gap`, `session/eventLogDegraded`, `session/logFlushDegraded`, `session/viewHealthChanged`, `initialized` | Not status or usage by name, or belonging to a feature this client never asks for. |
| Closes: unlisted | Any other name | The default. |

Each closing group shows the owner its own reason. Several names in the last two closing groups may well arrive in an ordinary text turn on a real host: a generated title (`session/nameChanged`), a model retry (`turn/modelRetryScheduled`, `turn/retryScheduled`), `turn/foregroundCompleted`, and the log and view health notices. They close because only their names were read. Moving one to the ignored row needs its documented fields or a recorded frame, and is a decision for each name.

## Process launcher

[muse-native-process.ts](../src/muse-native-process.ts) turns the scripted session into one that runs against a started process. It has been run only with [a test program](../test/fixtures/native-msp.cs) that the tests compile, named `fixture.exe`. It reuses the Grok native transport's pieces unchanged: the kill-on-close job helper ([grok-process.ts](../src/grok-process.ts), [grok-loopback.ts](../src/grok-loopback.ts)) and the pinned launch folder ([windows-installation.ts](../src/windows-installation.ts)).

| Concern | What happens |
|---|---|
| Command line | `serve` and nothing else. No model, prompt, flag or path is appended. |
| Environment | Fourteen explicit variables: `SystemRoot`, `WINDIR`, `PATH` (System32 only), the home variables (`HOME`, `USERPROFILE`, `HOMEDRIVE`, `HOMEPATH`, `APPDATA`, `LOCALAPPDATA`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`) pointing at the private home, `MUSE_HOME`, and `TEMP` and `TMP` pointing at the launch folder. The system root is read from the engine's environment. The test program saw eighteen names: Node's Windows process launcher also copies `LOGONSERVER`, `SYSTEMDRIVE`, `USERDOMAIN` and `USERNAME` from the engine when a map leaves them out. Synthetic key, endpoint, proxy, profile and engine variables planted in the engine's environment did not arrive. The process runs as the same Windows user, so this limits what is passed, not what can be read. |
| Data folder | `.muse` inside the private home, passed as `MUSE_HOME`. The session refuses a host whose `initialize` result reports any other `museHome`. This selects a profile. It is not filesystem isolation: the process runs as the Windows user. |
| Staging | A fresh launch folder outside the profile and the workspace. The image is copied there, the copy is hashed, and a copy that differs from the measured build is never started. Creating the folder first checks the drive, which can take seconds on a cold machine; cancelling the launch ends that check and no folder is made. |
| Start | One clock of 20 seconds from the first step to an open session. A host that exits, stays silent, writes a malformed frame, reports another data folder or reports another account never becomes a session. |
| Turn limit | The prompt window the shared launcher passes to the adapter, for the in-memory pipes and the process alike. A turn that runs longer is cancelled once and the session closes. The adapter refuses a window that is not a whole number of milliseconds above zero and at most ten minutes, the top of the range the owner can set, before it opens anything. The shared launcher passes 30 seconds to every Muse transport today, so [the tests](../test/muse-session.test.ts) call the adapter directly with 400 and 1,500 milliseconds. |
| Exit | Any exit that the owner's Close did not cause closes the session, retires the consent and offers no recovery. |
| Shutdown | Close ends the job, which ends every descendant, and waits for the pipes to close. The launch folder is then removed. If either cannot be confirmed, Close reports that cleanup is unconfirmed and can be retried. |
| Ownership | One launch at a time for each launcher object, taken before the first step of the start. A second start is refused while one is starting, running or being stopped. A stop cancels a start that is still pending, waits for it to end, and only then ends the job and removes the folder, so no host starts after a stop has returned. A cleanup that cannot be confirmed keeps the launch owned until a retry succeeds. The in-memory pipes follow the same rule. |
| Authority | The installation's file identity, the pinned folders, the sign-in marker, the execution profile's evidence, the owner's consent and the `muse` billing override are checked before each step of the start and before each owner message. Losing any of them stops the host. |

### What can start

The fixture kind starts only a file named `fixture.exe` and refuses any approval. The installed kind starts only a file named `muse.exe`, and only with an approval that names the same image path, private home, workspace and build and has not expired. The approval is a launch check that the caller supplies and the launcher compares at each step. It is not a live grant: it carries no authority, and the Registry evidence, the owner's trust and the billing override are checked separately by the shared launcher. Nothing in the repository creates an approval, calls the installed kind outside [one test](../test/muse-native-process.test.ts) that uses a copy of the test program, or registers either kind in the engine.

File checks, a measurement, a version result, a signed-out control, evidence for another route and another provider's billing override do not open a launch. The launcher asks the shared execution profile for `create`, `message`, `cancel`, `cleanup` and `billing` evidence on the exact descriptor, and the passive `muse-native` checks are different operations on a different descriptor.

### What a first real exchange needs

An installed Muse Code cannot be started by this code as it stands, and no single switch opens it. The parts below are missing. Each is the smallest change that would supply it, so each can be approved or rejected separately. None is made here. References to shared files are to `main` at f1b8b5d, after #240.

**1. An installed destination in the Muse launcher.**
- *File:* [muse-native-session.ts](../src/muse-native-session.ts), a Muse file.
- *Change:* `musePipeSession` accepts two destinations and maps them to the `scripted` and `windows-fixture` transports. A third destination would map to `installed`, pass a `trial`, and take its pipes from `museProcessPipes` with the `installed` kind and an approval.
- *Why:* nothing can describe an installed client to the shared launcher today.

**2. The in-memory ledger rule.**
- *File:* the same check at the top of `museAdapter` in `muse-native-session.ts` and of `scriptedMuseSession` in [muse-session.ts](../src/messaging/integrations/muse-session.ts).
- *Change:* allow a file-backed ledger for the installed destination only. Both scripted paths and the test program keep the refusal.
- *Why:* the engine's ledger is a file, so no Muse session can exist in a running engine while the rule stands. The rule is what guarantees today that scripted work never writes to the real ledger. Changing it is a safety decision for the owner.

**3. The single-attempt rule. No change.**
- *File:* [native-session.ts](../src/native-session.ts), shared.
- *Change:* none. A first real exchange fits the rule as it stands: an `installed` transport with a `trial` is one exact prompt and one attempt, including a failed start, and closes within 60 seconds.
- *Why it matters later:* everyday use is more than one prompt. On `main` the shared launcher also accepts an `installed` transport with `conversation: "owner"`, Provider Managed only, with durations the owner sets. That needs no rule change either, only this branch brought onto `main`.

**4. A measurement of the installation. Exists, and has accepted only the test program under a signer the test supplies.**
- *File:* [muse-installation.ts](../src/muse-installation.ts). Nothing imports it but [its tests](../test/muse-measurement.test.ts).
- *What it does:* `measureMuseInstallation` takes a path, a private home and a workspace. The shared `withWindowsImage` verifies the signature and hashes the file under a lock, and the shared `pinInstallation` and `directoryPin` pin the file, its folder, the home, the data folder and the workspace. The file name and the signer are the ones the `muse-native` adapter registers. It returns the executable, its SHA-256, the home, the workspace and a `current()` that turns false, for good, once any of the five is seen to be another than the one measured. A home inside the workspace, or the reverse, is refused. Nothing is executed, nothing is written, and no release, digest, size or version is expected.
- *What it does not do:* it opens nothing. The installed kind still needs the caller's launch check, the Registry evidence, the owner's trust and the billing override. `museProcessPipes` now refuses a measurement made for one workspace when it is asked to start in another.
- *Still assumed:* no real file has passed it. The test program is unsigned, so every test that accepts a file supplies the signer's name in place of the Windows check, with the real file identity, bytes and pins. The real check has run on the unsigned test program and on a copy of the Node binary, which another publisher signed, and refused both. It has never seen a file the vendor signed, so assumption 25 stands. The profile is pinned as two folders, not by content: no documented file holds the sign-in, so a sign-out and sign-in inside the same folder is left to the account comparison in part 5. `current()` reads the disk when it is called and sees nothing between two calls.

**5. Account evidence. The comparison exists, against the scripted host and the test program. The recorded identity does not.**
- *File:* `muse-session.ts`, with the account passed in by `museAdapter`.
- *What it does:* the session is given the owner-stated account. After `initialize` and before `session/start` it calls `account/read` and requires `state: "accountLogin"`, `credentialRequired: true` and a `label` equal to the stated account, character for character. A different, missing, partial, malformed, refused or absent answer creates no session and closes the connection, which stops a started host. Any later `account/changed` closes the session, even one that reports the same account. Only the verdict is kept: the answer is not stored, shown, logged or put in an error. A matching account opens nothing by itself. The Registry evidence, the owner's trust, the billing override and the adapter's own evidence are checked as before.
- *Still missing:* the adapter's `read` has no source for an installed client. The owner states the account when the installation is reviewed, and part 6 is what would record it.
- *Still assumed:* assumption 30 below. [The research note](muse-identity.md#account-state) gives the three limits that remain even when the reading works: the label is display text and not a stable id, no billing workspace is reported, and a sign-in generation covers one launch only.
- *Why it needs the owner:* reading the account from a real host means starting the installed binary with a real sign-in present.

**6. An operator command that records a review.**
- *File:* a new Muse file. [native-qualification.ts](../src/native-qualification.ts) cannot be reused as it is.
- *Change:* the two steps are the right ones. `prepare` measures an installation and prints an empty report. `record` measures again, refuses a stale, mismatched or superseded report, and writes one Registry observation for each of `create`, `message`, `cancel`, `cleanup` and `billing` in one transaction, with the engine stopped. It is local only, on no HTTP or agent route. But the existing file imports Grok's measurement, release schema, release id, trial protocol and catalogue, and writes `native-releases.json`, which only the Grok selection reads. Muse needs its own descriptor, because the launcher asks for evidence on the exact descriptor that `nativeDescriptor` derives from the Muse identity, provider and integration. What the two would share is the recording loop of about twenty lines. Extracting it changes a shared file. A Muse copy is about sixty lines plus the measurement in part 4.
- *Why:* the Registry evidence is the approval. Nothing writes it for Muse. It is not built because it is not a straight reuse, and a recorded review means something only after a real run that someone reviewed.

**7. Registration in the engine.**
- *Files:* [main.ts](../src/main.ts) and, for the second shape, [server.ts](../src/server.ts), [api-types.ts](../src/api-types.ts) and [Settings.tsx](../web/src/Settings.tsx). All shared.
- *Shape A, one launcher in the list:* in `main.ts`, build the Muse launcher when a recorded review exists and add it to `launchers`, about ten lines. Nothing else changes. Settings would then show it with the wording it uses for offline launchers: "Hosted billing: Blocked", "This check cannot send a hosted request" and "Open offline session", with no separate confirmation of a hosted start and no display of the account, workspace, expiry or exact prompt. Those belong to the release selection, which only the Grok route has. Not recommended, because the page would describe a hosted start as offline.
- *Shape B, a second release selection:* the `NativeReleases` interface is already provider-neutral, but `startServer` takes one and compares against it in five places, and the launcher list returns one `releases` view. Taking a list in those places, and rendering one picker for each in Settings, lets Muse supply its own selection from a Muse file and get the hosted-start confirmation and the display that Grok has. It is a change to shared server, API and page code, and the page change needs the screenshot review in [ui-components.md](ui-components.md).
- *Why:* a launcher the engine does not construct cannot be opened by the owner.

**8. An explicit notification list. Exists.**
- *File:* `muse-session.ts`, with [the table above](#notifications).
- *What it does:* six status and usage notices are ignored, and every other name closes the session, each group with its own reason.
- *Still assumed:* the names come from a second-hand reading and seven of the 85 were not returned. What a notice carries is judged from its name. A real host may send a closing notice in an ordinary turn, and may send `usage/changed` with a session id or a status notice without one. Each is settled by recorded frames, not here.

**9. Contributor mode and web access for each launch.**
- *File:* `museEnvironment` in [muse-native-process.ts](../src/muse-native-process.ts).
- *Change:* add the documented per-run controls `MUSE_CONTRIBUTOR_MODE=0` and `MUSE_ENABLE_WEB_TOOLS=0` to the allowlist.
- *Why:* subscriptions default to Contributor mode, and the documentation does not say whether `muse serve` honours either variable. The values are the owner's decision, and the effective settings still have to be read from a real host before any turn.

Once parts 1 to 7 exist, the Registry record for one measured installation is the single approval that opens that installation. The owner's trust decision and the `muse` Provider Managed override then open each session, as they do today.

### Assumptions about the installed client

| # | Assumption | Basis |
|---|---|---|
| 26 | `muse serve` with no further arguments speaks MSP on its standard input and output. | Documented for the 1.4 series in the research. No flag for a data folder, model or privacy setting is assumed for `serve` |
| 27 | `MUSE_HOME` selects the data folder, and `initialize` reports that folder as `museHome`. | `museHome` is documented. The variable is not: only `XDG_CONFIG_HOME` is documented as moving a folder, and it moves the settings file. If the client ignores `MUSE_HOME` and reports another folder, the start is refused |
| 28 | The client is one self-contained image that runs from a copy in another folder. | Assumed. If it needs files beside it, the start fails closed and staging must be redesigned |
| 29 | A key in the environment takes precedence over a stored sign-in, so no provider variable from the engine's environment may be passed on. | Documented (`META_API_KEY`) |
| 30 | `account/read` takes no parameters and returns the account state itself: `state` as `loggedOut`, `envKey`, `apiKey` or `accountLogin`, an optional display `label`, and `credentialRequired`. `account/changed` carries the same state and names no session. For a stored browser sign-in the label is the account the owner would state. | The fields are documented, as experimental. The parameters are not shown in what was read. The handshake asks for no experimental opt-in, and whether a host answers an experimental method without one is unknown: if it refuses, no session opens. What the label holds for a real sign-in is unknown, and so is the `state` a subscription sign-in shows: the session requires `accountLogin`, so any other lane opens nothing |

## Installation

Finding an installed client and showing it use shared paths only: the [adapter list](../src/agents/client-adapters.ts), the [shared lifecycle](client-qualification.md), the Capability Registry and Settings. There is no Muse page, route or record. Nothing here installs, updates or runs anything, and [the tests](../test/muse-installation.test.ts) use a synthetic machine and synthetic files.

| Question | Answer |
|---|---|
| Where it is | `AGENT_CONNECTOR_MUSE_EXE`, or the first `muse.exe` under a drive path on `PATH`. The vendor documents a PowerShell installer that "puts a native `muse` binary on your path" and names no folder, so no folder is searched. The path appears only in the local operator's report from `node src/client-check.ts muse-native`. Settings shows one-way identities, never a path. |
| Signed image | Windows must verify the file from its local cache as signed by Meta Platforms, Inc. An unsigned file, another signer's file, a redirected path or another file name is never recorded. |
| Architecture | The `image-x64` check reads the PE header under the file lock. |
| Staging | The `stage-integrity` check copies the file to a disposable folder, hashes the copy and removes it. |
| Version | Windows file metadata when present, otherwise unknown. `muse --version` is documented, but running it is an execution and the adapter offers no version contract. |

What the owner sees in Settings:

| State | Where | Shown |
|---|---|---|
| Missing, never found | Diagnostics, Local compatibility | No Muse entry. Installation identities says "No installation in recent history" only when no client of any provider was found. |
| Missing after it was found, moved, renamed or no longer verifiable | Local compatibility, Installation identities | `muse native · image`, "Unverified. Check path and signature." The fingerprint and build are withdrawn. |
| Present | Installation identities | "Recorded on disk", the file version or "Version unknown", the installation slot, fingerprint and build SHA-256. |
| Present | Offline check history | "Windows image format" and "Staged copy integrity", each Passed, Failed or, after seven days, Expired. A replaced image gets its own check records. |
| Present but unqualified | The launcher card, once a launcher is registered | Session creation, Messaging, Cancellation, Cleanup and Billing check each "Not yet qualified", with "Required capabilities need verification." Trust cannot be given and no session opens. The two file checks never change this. |
| Present and qualified | The launcher card | The five lines "Qualified" for that exact image, account, model and workspace. Trust can then be given, and the `muse` billing override is still separate. A replaced image is a different descriptor and starts at "Not yet qualified". |

Two things Settings does not show, both by the shared design. A client that was never found has no line, because the card lists Registry history and a missing client has none. And the card does not join an installation to its checks: each check belongs to its own profile. Showing either means changing the shared card for every provider. The last two rows need part 7 of [What a first real exchange needs](#what-a-first-real-exchange-needs): no Muse launcher is registered, so no launcher card exists in a running engine today.

## Known gaps

- **No outbound identity.** No relay binds a tool call to the session. The session declares no `identity` and no `tools`. The reply-exchange tests present the session's principal themselves. [The research note](muse-identity.md) compares what Muse Code documents against the requirement and recommends one mechanism. It is a judgment call that needs three observations from a real host, so nothing is built.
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
4. Enumerate every notification a real host sends in a text turn and compare it with [the explicit list](#notifications). Decide each name that closes an ordinary turn.
5. Establish whether `session/list` and `session/read` are free of side effects on a real profile before pointing history at one. Until then history has no source.
6. Qualify a billing route for the exact account, and verify the effective Contributor Mode, before any turn. A working sign-in or handshake settles neither.
7. Review the [process launcher](#process-launcher) against the installed client's real command line, environment and data folder, and decide each part under [What a first real exchange needs](#what-a-first-real-exchange-needs).
