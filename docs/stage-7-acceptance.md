# Stage 7 acceptance map

Stage 7 shipped on 4 December 2026 at `8bdc88d`. PR #41 integrated M7 preparation at `30fc5c2`, M6 at
`7dc38a8` (PR #42) and main at `ef8695e` (PRs #43 and #44). [Published release](https://github.com/nightwindtilldawn/agent-connector/releases/tag/v0.5.0)

The [acceptance criteria](stage-7-design.md#12-acceptance-tests) include automated and real-client checks.
“Covered” in the first table denotes an automated regression. The live tables identify the clients, revisions and fixtures exercised.

## Automated cases

| §12 case | Evidence | Status |
|---|---|---|
| Directional cross-project authorization | `messaging-core`: "acceptance: directional cross-project authorization, and replies along it" | covered |
| Pair approval doesn't grant projects | `messaging-core`: "acceptance: a pair approval doesn't grant projects"; `projects`: "directions and pairs…" | covered |
| Revocation after approval, before dispatch | `messaging-core`: "acceptance: revoked after approval, before dispatch…" | covered |
| Concurrent sends on one exchange budget | `messaging-core`: "acceptance: concurrent sends on one exchange budget…" | covered |
| Session rate | `messaging-core`: "acceptance: the session rate…" | covered |
| Forged or mismatched session identifiers | `messaging`: "Claude Code identity…", "Claude Code's fallback is narrow…" (a real mismatch revokes and rebinds; an unknown session is refused), "Codex identity…cross-checked", "review of PR #34: a concurrent bind never receives another request's grant…"; `messaging-core`: "boundaries: …mismatched callers…" | covered |
| Hidden and unavailable sessions | `messaging-core`: "acceptance: hidden, revoked and unavailable recipients are denied…"; `messaging`: "Codex's session source…" (reviewer and archived threads) | covered |
| Malformed content and delimiter injection | `messaging-core`: "messenger: denials…bad content…" (empty, NUL, configured and recipient's own limit); `messaging`: "framing: a message can't close its block…" (markers, crafted title); **M7**: "§12 injection: a fake header, reply line and markers…" (end to end, through a real channel) | covered (M7 closed the fake-header and fake-reply-line part) |
| Duplicate requests and ids | `messaging-core`: "messenger: journaled before dispatch…idempotent…" (an id collision fails rather than overwrites) | covered |
| Restart recovery | `messaging-core`: "messenger: restart recovery looks for evidence and never redispatches…", "a refused dispatch fails, an unclear or crashed one is uncertain" | covered |
| Manual resend | `messaging-core`: “Send Again links a new message…”, “Send Again checks the original sender's current session…”, “resend and held release honor the relay integration…”, “purge during resend eligibility…” | covered: an explicit action gets a linked ID, a retried action key sends once, current authorization and budgets apply, legacy or purged content cannot be resent |
| Expired held messages | `messaging-core`: "acceptance: an expired held message is expired…" | covered |
| Genuine replies | `messaging-core`: "acceptance: genuine replies…" | covered |
| Purge | `stage7-acceptance`: “§12 purge: the engine log never held the text…” and “§12 purge: a Windows-locked prompt stays pending…”; `messaging-core` partial-purge and in-flight handoff cases | covered: HTTP purge reports partial cleanup under a real exclusive file lock. The journal is cleared immediately, the pending row contains only target IDs, and retry after reopening the ledger removes channel text and preserves the observed receipt. A repeated retry is a no-op. |
| Retention | `messaging-core`: "acceptance: retention clears text…"; scheduled with `tidyLedger()` in `src/main.ts`, not inside it | covered (the schedule itself has no test; the wording "inside `tidyLedger()`" means its schedule) |
| New adapter without core changes | `messaging-core`: "acceptance: a new adapter without core changes…"; `messaging`: "relay ↔ engine…a new adapter needs no core change" | covered |
| Existing replies | `reply`, `workbench` ("the reply footer keeps each harness's composer…"), `codex-open` (Codex replies), `antigravity`, `messaging` ("a closed Codex conversation…accepts a user reply…") | covered |
| Workbench routes default-deny | `workbench-auth`: "the route table…", "the server: default deny…" | covered |
| Agent and hook credentials can't climb | `workbench-auth`: "the server: …credentials that can't climb…" | covered |
| Pairing | `workbench-auth`: "sessions: …codes work once…", "the server: …pairing…" | covered |
| Cross-site requests | `workbench-auth`: "the server: …cross-site checks…" | covered |
| No credential in `server.json` beyond the hook key | `workbench-auth`: "the server: …server.json"; `engine-start`; **M7**: "the hook sends only the hook key…" (the old-token fallback is gone) | covered |
| Limiter rollback | `messaging-core`: "acceptance: limiter rollback…" | covered |
| Idempotency across availability changes | `messaging-core`: "acceptance: idempotency across availability and authorization changes…" | covered |
| Genuine reply by evidence | `messaging-core`: "acceptance: genuine replies…by evidence once observed" | covered |
| Grant cleanup and bounds | `messaging`: "grants: …", "bind rate…", "saturation past 64 contexts…", "bind rate over the API…" | covered |
| Claude Code fallback narrowed | `messaging`: "Claude Code's fallback is narrow…" | covered |
| Canonical project identity | `projects`: "canonical paths: …" (case, 8.3 names, junction, `subst`), "placement: …linked worktrees…", "a registration that no longer resolves matches nothing…" (Windows only; skipped elsewhere) | covered |
| Framed requests are actionable | live only; see below | **live** |

## Integrated Windows checks

- On 3 December 2026, the integrated Windows suite passed 275/275 with zero skipped, and the production web build passed. The Windows suite requires real process-table access and permission to create a test junction.
- The Messages query includes old held approvals beyond its latest 100 rows. The test “the Messages view keeps approvals older than the recent journal window” retrieves and declines one.
- `workbench-auth` exercises the authenticated sign-out route with a paired browser. The old browser loses access, the desktop credential and agent discovery still work, the existing grant remains valid and the hook credential still passes authentication.
- The workbench routes checked in the integrated source are listed below. The workbench credential requirement covers reads and writes. The agent and hook use their own credential audiences.

| Workbench operation | Evidence or contract |
|---|---|
| `GET /api/v1/messaging/messages` | Latest 100 plus older held messages. Includes exchange participants. Runtime state `observed` is shown as **Delivered**. |
| `GET` or `POST /api/v1/messaging/policy` | Reads or updates policy. The `/api/v1/policy` alias accepts GET or PUT. |
| `POST /api/v1/messaging/messages/:id/resend` | Requires confirmation and an action key. Returns a new linked message in the original exchange. Duplicate delivery or execution is possible. |
| `POST /api/v1/messaging/exchanges/:id/stop` or `extend` | Stop closes the exchange to further sends. Extend takes `more`. |
| `POST /api/v1/messaging/purge` | Requires confirmation. Reports `cleared` journal copies and `pending` channel cleanup targets. External copies cannot be recalled. |
| `GET` or `POST /api/v1/messaging/cleanup` | GET reports pending targets. POST retries cleanup and returns the remaining count. |
| `POST /api/v1/messaging/sign-out-browsers` | A confirmed request invalidates browser sessions. The app, hook and agent keep their separate access. |

## Live acceptance and release

| Check | Status and required observation |
|---|---|
| Two Claude Code sessions in different projects and one Codex session | **Verified live on Windows, 4 December 2026, at `4150fd0`.** Claude A and Codex bound in project-a, Claude B in project-b. The workbench attributed both intentional identical sends to Claude A. Claude B recorded separate receipts for `m-39dddf71464a` and `m-ada284fcface`. |
| Interruption and revocation | The test engine was terminated while the journal showed `accepted` for `m-bfc357e14576`. Restart recovered it as `uncertain`. The original retained that ID and state. Only explicit Send Again created a new attempt. A separate held request, `m-bce6213b55b7`, survived the same restart. Its project direction had been revoked while it waited. Release was denied, with no prompt file for Claude B. |
| Framed requests on both clients | Claude B received `m-bd05c49f358d` and withheld its reply until the user authorized an answer. Claude A observed the linked reply `m-77a8d1d25e72`. For Codex's request `m-c5ffc40d096c`, Claude A replied JADE via `send_message`, and Codex observed `m-d4f52f2bc6e3`. For Claude A's request `m-8828cfa0ad84`, Codex replied AMBER via the one-time approved tool call, and Claude A observed `m-3f3ddb1f603f`. Both agents followed the user's palette instruction. Each reply referenced its request and stayed in its original exchange. |
| Workbench controls with real sessions | Verified in production Electron with the real M7 test sessions in light and dark. Send Again warned of duplicate delivery or execution and created `m-271405dfcc71` in the interrupted exchange. Extend changed the budget from 6 to 7. Confirming Stop closed the exchange. The held record was verified through the authenticated workbench API after restart. |
| Live purge and cleanup recovery | Electron disclosed that external transcripts and provider copies cannot be recalled. Confirming the purge cleared 11 journal copies and reported one pending cleanup while Windows held a text-free Claude receipt open. All 12 original rows retained their metadata with null text. The pending target held only identifiers. After releasing the lock, Retry pending cleanup reported zero, and a second retry also returned zero. The observed delivery and original receipt timestamps survived. Send Again on the purged uncertain message was denied without creating another attempt. The automated Windows case above separately exercises a locked prompt containing text. |
| Desktop sign-in and Open in browser | **Verified live on Windows, 3 December 2026.** A production Electron renderer obtained HTTP 200 for its authenticated session and sessions list. Running the Open in browser command launched the OS default browser, which redeemed its one-time link and received HTTP 200 for the authenticated session using its cookie. Only route, credential category, client category and status were recorded. The tray menu click itself was not exercised. |
| Installed approval hooks | A real Codex `whoami` permission card was allowed once in the paired browser. The tool returned the correct thread and workspace. Claude B displayed a real `AskUserQuestion` card in Electron and reported the selected marker. A disposable project-local rule also prompted for exactly `node --version`. Its Bash permission card was allowed once through the authenticated workbench API and Claude B reported Node v24.19.0. |
| Release | PR #41 merged at `8bdc88d`. Windows CI passed lint, formatting, type checks, all 305 tests (zero skipped) and the production web build on that commit. The published `v0.5.0` tag points to it. [Merged-commit CI](https://github.com/nightwindtilldawn/agent-connector/actions/runs/47285641420) |

Grok sender participation remains a separate phase.

## 0.5.0 candidate after PRs #43 and #44

The first run used two real Claude Code sessions and one real Codex thread at `4150fd0`. The integration at
`92cbb5f` includes main through `ef8695e`. The combined engine and the production Electron renderer from
`78019c7` ran against the dedicated test state. The local Windows suite passed 305/305 with zero skips.
[Windows CI on the code candidate](https://github.com/nightwindtilldawn/agent-connector/actions/runs/47283982963)
also passed lint, formatting, type checks, all 305 tests and the production web build. Test transcripts,
database snapshots and credentials stay outside the repository.

| Acceptance area | Impact and scope of evidence |
|---|---|
| Intentional identical sends, interrupted dispatch and recovery, reply framing, wake policy | Channel transports, framing, outbox observation, restart recovery and budget accounting are unchanged since the first run. Its real receipts and linked replies cover those mechanisms. New ownership checks apply before dispatch. |
| Subordinate exclusion | PR #43 adds ownership classification. The isolated engine ingested a controlled Codex spawned-thread header. Its parent was visible in the workbench. Real Claude A listed both eligible Claude sessions and omitted the child. Its direct send to the child was denied for subordinate status (`m-6ae90b2dce2e`). The automated suite covers the sender side, unknown ownership and ownership changes at commit. |
| Approval routing | With #43's sidebar grouping, a real Claude B Bash approval appeared when B was selected and was absent with A selected. Allow once in Electron returned Node v24.19.0 in B. The Codex permission hook and request route are unchanged from the original real Codex approval. |
| Cross-project revocation | After removal of the A→B project direction, approving the genuine held send `m-d63add4db0eb` in the new workbench produced a denial. The journal recorded it and no recipient prompt was created. |
| Manual resend | A Windows lock during a genuine handoff left `m-e7f349edd9a4` uncertain. Electron showed the duplicate warning. Confirming Send Again created exactly one linked attempt in its original exchange, `m-b8ee4c19d8ab`, observed by Claude B. The original remained uncertain. |
| Purge and cleanup | In Messaging → Data & privacy → Retention, purge and cleanup, the recall warning and purge confirmation were shown, then cancelled to preserve the run. For a controlled text-free channel receipt, Electron reported one pending after retry under lock and zero after unlock. Another API retry returned zero. Receipt timestamps survived. The confirmation still posts the same confirmed purge request and the purge handler and journal implementation are unchanged. The confirmed 11-copy purge on real data at `4150fd0` and the combined Windows test for a content-bearing locked prompt cover deletion. |
| Desktop pairing and sign-out | Engine discovery, pairing, route authorization and the Electron browser launch command are unchanged. The original live sign-in and browser launch still apply. The Windows suite exercises browser revocation with the other credential audiences intact. |
