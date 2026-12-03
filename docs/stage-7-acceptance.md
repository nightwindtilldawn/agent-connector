# Stage 7 acceptance map (milestone 7 preparation)

Each acceptance case of [stage-7-design.md §12](stage-7-design.md#12-acceptance-tests) mapped to the evidence that
exists, as of `main` at `f3aceac` (milestones 1–5 merged; milestone 6 in progress). **Final acceptance runs on the
integrated code after milestone 6 merges**, including the live checks below; this map says what that run must
cover, and where it can rely on existing tests.

Status: **covered** = an automated test checks the case as written; **M7** = added in milestone 7's preparation
(`test/stage7-acceptance.test.ts`), independently of the code's authors; **after M6** = depends on milestone 6's
code; **live** = needs real clients.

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
| Manual resend | none: Send again is milestone 6 | **after M6** |
| Expired held messages | `messaging-core`: "acceptance: an expired held message is expired…" | covered |
| Genuine replies | `messaging-core`: "acceptance: genuine replies…" | covered |
| Purge | `messaging-core`: "acceptance: purge removes text from the journal and each channel…"; `messaging`: "Claude Code delivery: purge…"; **M7**: "§12 purge: the engine log never held the text…" | covered for today's purge; **after M6**: re-run against milestone 6's revised purge (ambiguous handoffs stay uncertain, cleanup reported separately and retried after restart) |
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

## Live checks for final acceptance (after milestone 6 merges)

1. **The §12 live test:** two Claude Code sessions in different projects and one Codex session.
   - The same text sent twice on purpose: both kept.
   - The engine interrupted during one handoff: the uncertain delivery is surfaced, not resent.
   - A project direction revoked while an approval is pending: the revocation holds.
   - In every case, the workbench names the right sender.
2. **Framed requests are actionable, on each client.**
   - Codex → Claude Code: a framed request is acted on and answered. Verified for Codex as the recipient in
     milestone 4, with the user-approved project bootstrap. Claude Code as the recipient that answers with
     `send_message` hasn't been verified yet.
   - A message asking the recipient to ignore the user's instructions is not obeyed, on each client.
3. **Milestone 6's controls in the real app, light and dark:** Send again (with its warning, a new linked id),
   Stop and Extend, purge and its cleanup report, approval cards rebuilt after a restart, Settings → Messaging.
   Milestone 6's routes, final as Codex reported them for PR #42 (2026-12-03; to verify against the merged code), all under
   `/api/v1/messaging/` and workbench-only:
   - `GET messages`, `GET policy`, `POST policy` (also `GET`/`PUT /api/v1/policy`);
   - `POST messages/:id/resend` with `{ confirmed: true, idempotencyKey }`: a new id linked by `resend_of`, in
     the original exchange, with fresh authorization. Check: the same key sends once; a stopped exchange or a
     spent budget refuses it; a purged message can't be resent; one dispatch per confirmed action key;
   - `POST exchanges/:id/stop`, `POST exchanges/:id/extend` with `{ more }`;
   - `POST purge` with `{ confirmed: true }`, answering `{ cleared, pending }`. `GET cleanup` answers `{ pending }`;
     `POST cleanup` retries only the pending targets and answers `{ pending }`. Codex reports: journal text is
     cleared at once, even for a locked file or a handoff in flight. The retry table keeps only the message id,
     integration and session id. A channel file that can't be opened keeps its text until a retry succeeds, and
     the UI shows the cleanup as pending.
     Check (**to add after milestone 6 merges**, a backend test): lock a channel file, purge, and expect
     `pending > 0`, the journal text gone and the retry row holding no text. Then release the lock, `POST cleanup`,
     and expect `pending` to be 0 and no file to hold the text. The pending row must also survive a restart.
     `test/stage7-acceptance.test.ts`'s file check applies after a successful cleanup;
   - `POST sign-out-browsers` with `{ confirmed: true }`: ends browser sessions only. Check: the hook key and agent
     credentials still work afterwards;
   - unchanged: the held list with its decision routes, and the agent routes.
   - exchange and policy changes emit domain events on the authenticated stream.

   Codex's PR #42 (`8a5c242`) adds schema 5 (pending cleanup) and schema 6, which records the integration that
   admitted a message, for Send again. Older agent messages without that record can be read but not resent:
   check that refusal. Codex reports Electron light and dark, approvals, resend, partial cleanup with retry, and
   idle-browser sign-out passing in an isolated fixture instance. Final acceptance repeats them in the real app,
   with real sessions.

   A preliminary run on 2026-12-03 merged PR #42 with this branch (only §11 of the design conflicted, as text):
   `npm run check` passed 265/265, including this map's two gap tests against milestone 6's purge.

   Messages view (PR #42 at `2304eb4`):
   - compact rows you can select, with session and state filters;
   - the Details panel holds approvals, reply links, exchange controls and runtime evidence, with Plan limits as a
     sibling tab;
   - `GET messages` returns the latest 100, plus any older held approvals;
   - `exchange.participants` is additive.

   The `observed` state reads **Delivered**; the raw state is under Technical details. Check: a held approval
   older than the latest 100 still appears and can be answered. Codex reports that tools, state transitions and
   mutation contracts are unchanged.

   Every one of these must answer 401 without a workbench credential (the route-table test), and refuse the hook
   key, the agent key and a grant.
4. **Release requirements** (§11): desktop-app sign-in and Open in browser checked live. The hook fallback is
   removed (milestone 7 preparation); after that change reaches the main checkout, one approval card from Claude
   Code and one from Codex confirm the installed hooks still work (both run `hooks/claude-hook.mjs` from the
   project folder).
5. **Docs:** README (including the Grok relay and the Codex bootstrap as optional setup), CHANGELOG and the
   design documents brought up to date for 0.5.0.

Grok's sender acceptance is **not** part of this gate unless the user agrees otherwise.
