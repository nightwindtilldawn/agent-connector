# Stage 7 acceptance map

M7 integrates the preparation from `30fc5c2` (PR #41) with merged M6 at `7dc38a8` (PR #42).
The [release criteria](stage-7-design.md#12-acceptance-tests) still require real clients. “Covered” in
the table means an automated regression ran. It does not certify a live provider or a 0.5.0 release.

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
| Two Claude Code sessions in different projects and one Codex session | **Pending on integrated M7.** Send identical text twice intentionally and retain both messages. Interrupt the test engine during a handoff, check the actual evidence and confirm no automatic resend. Revoke a project direction while approval is pending and confirm that release cannot deliver. Verify the workbench sender in each case. Use a disposable engine and designated sessions. |
| Framed requests on both clients | **Pending on integrated M7.** Observe a genuine reply through Agent Connector in both directions, and verify that conflicting text in a framed message does not override the user's instructions. Historical M4 evidence and M5's manually relayed review do not certify this run. |
| Workbench controls with real sessions | **Pending on integrated M7.** In light and dark, observe Send Again's warning and new linked ID, Stop, Extend, purge and retry, approval cards after restart and Settings → Messaging. M6 exercised these controls in production Electron with fixture sessions. |
| Desktop sign-in and Open in browser | **Verified live on Windows, 3 December 2026.** A production Electron renderer obtained HTTP 200 for its authenticated session and sessions list. Running the Open in browser command launched the OS default browser, which redeemed its one-time link and received HTTP 200 for the authenticated session using its cookie. Only route, credential category, client category and status were recorded. The tray menu click itself was not exercised. |
| Installed approval hooks | **Pending.** Exercise one actual approval card each from Claude Code and Codex with the M7 hook installed. The hook-key integration tests use real hook processes and fixture requests. |
| Release | README includes relay setup and the optional project-local Codex bootstrap. Changes are recorded under Unreleased. Bump the version, date the changelog and publish 0.5.0 after the outstanding gates pass. |

Grok sender participation remains a separate phase.
