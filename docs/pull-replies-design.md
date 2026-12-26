# Pull replies: ending the in-turn reply deadlock

Status: **approved in principle by the user (2026-12-04)**; merged the same day (PR #50, `9448b46`) after revisions from an
independent code review (crash window, stale copies after waits, per-reply isolation, Codex quiet turns) and an
independent Codex review (re-checks on every native path, one transaction per answer, unknown replier place,
partial registry reads, long Codex turns, paging, rate accounting). Scope is
deliberately narrow: it resolves the turn-level communication deadlock and nothing else. No scheduler, no automatic
steering, no new database, nothing from Stage 8.

## 1. The problem

Both native deliveries hand a message to the recipient as its **next user prompt**, and that prompt runs only when
the session is idle:

- Codex: `thread/queue/add` (`src/agents/codex-send.ts`). Evidence of arrival: the `client_id` in the rollout.
- Claude Code: the plugin claims the prompt file within about a second (`takenAt`), then `$.prompt.submit` waits
  for the session to be idle (`claude-plugin/hooks/register.ts`). Once claimed, the text is in Claude Code's memory
  and can't be withdrawn.

So an agent that asks for an answer and waits for it **inside its turn** can never receive it: the answer is queued
behind the very turn that is waiting. Reproduced from the ledger and the transcripts on 2026-12-04:

- **Codex as requester.** Codex sent `m-8bad20557417` (require_reply) at 03:33:00, then slept
  30+45+50+45+50+60 s in the same turn (each step re-read about 225k cached input tokens). Claude's reply
  `m-63fd3ed8c69c` was queued at 03:33:41 and entered Codex only at 03:38:48, through a mid-turn steer ("Sleep
  interrupted by new input"). Three replies queued since 03:23–03:24 entered at the same instant.
- **Claude Code as recipient.** Codex's request `m-1bbce0cbc3e2`, released at 02:55:02, reached Claude only at
  03:06:33, the moment Claude's turn (02:53:39–03:06:30) ended.

Withdrawing the native copy when an agent pulls its reply is not possible (Claude claims it within a second; Codex's
queue offers no removal), so duplicates must be prevented **before** anything is handed to native delivery.

## 2. The design

### 2.1 Opt-in on the request

`send_message` takes an optional `reply_delivery`: `"native"` (default; today's behaviour, unchanged) or `"pull"`.
It's a property of the **request** and applies to the **direct replies** to it (`reply_to` = that message). It is
separate from `require_reply`: one says an answer is expected, the other how answers come back. Stored as
`agent_messages.reply_delivery` (migration 9; NULL means native).

**Capability qualification.** `"pull"` is accepted only when the sender's integration declares the `get_replies`
tool and its `Delivery` implements `turnActive` (§2.3). The core reads only these declarations: no agent is named.
Otherwise the request is denied with a reason (guard `reply-delivery`), and nothing is sent.

The existing **return-channel** guard is unchanged at send: with `require_reply`, the requester must be able to
receive natively now, because native delivery stays the fallback for a pull reply.

### 2.2 Two new states

| Fact | Representation |
|---|---|
| journal acceptance | `accepted` (unchanged) |
| held for the user's approval | `held` (unchanged; never retrievable, never listed with text) |
| pending pull | **`retrievable`**: accepted, waiting for the requester to call `get_replies`; nothing handed to native delivery |
| MCP retrieval | **`retrieved`**: the engine committed the hand-over to the requester's relay. Not proof the model read it. |
| native delivery | `queued` → `observed` (unchanged; `observed` only on runtime evidence) |
| agent acknowledgement | the requester's own follow-up message with `reply_to` (now also allowed on a `retrieved` parent) |
| task completion | out of scope (Stage 9; `correlationId` stays reserved) |

### 2.3 Where a reply goes

A direct reply to a pull request, addressed to the request's sender, is written **`retrievable` inside the accepting
transaction itself** (guards and limiters as today), on every path to acceptance: a fresh send, a held reply the
user approves, and Send again. Nothing waits between the commit and that state, so no crash can strand it.

- Right after the commit the requester's turn is asked. **Not active** → the same guarded native claim as the
  fallback (§2.5): re-checked against current permissions and content after the wait, then compare-and-set
  `retrievable → accepted` and dispatched from the journal's current row.
- **Active** or **unknown** → it stays `retrievable`. Nothing is dispatched.

`Delivery.turnActive?(sessionId): boolean | "unknown"` is a new optional capability:

- Claude Code: the registry's status `busy` or `waiting` (a permission prompt in the middle of a turn) → true;
  `idle` → false; a session no longer running → false; its process couldn't be checked, or the registry couldn't be
  read whole (its folder, or a file being rewritten) → "unknown".
- Codex: the thread's writer lock not held → false (a crashed Codex releases it); otherwise the rollout's last
  `task_started` / `task_complete` / `turn_aborted` (`codexTurnOpen`) → true / false, however long the rollout has
  been quiet (a long tool call is still mid-turn: quiet time is not evidence). The rollout is read from what was
  appended since the last reading that found an event, otherwise backwards up to 16 MB, so a verbose turn's
  `task_started` isn't lost; no such event within that → "unknown".

### 2.4 Exactly one delivery path

A `retrievable` reply leaves that state by exactly one durable compare-and-set inside a SQLite `BEGIN IMMEDIATE`
transaction of the single-writer engine:

- **pull**: `retrievable → retrieved` (in `get_replies`), or
- **native**: `retrievable → accepted` (in the follower), followed by the existing `dispatch()`.

Both start from `retrievable`; whichever commits first wins and the other finds the state changed and does nothing.
Neither ever moves a message back. Across a restart the journal is the claim: a reply still `retrievable` is picked
up by the next fallback pass (or by `get_replies`); a `retrieved` reply is never dispatched (no path leads from it to
native delivery); a reply claimed for native delivery whose dispatch was cut short by a crash is found by the existing
restart pass as `accepted`, observed rather than redispatched, and becomes `uncertain` with no evidence (the same
window and outcome as today's accept → dispatch), never retrievable again. Every path re-reads the row after any
wait, so a purge during a wait is never undone from a stale copy.

### 2.5 The native fallback (the existing follower)

The follower already runs every 3 seconds. For each `retrievable` reply:

- `turnActive` **false** → native fallback now.
- `turnActive` **true** → wait. **No timeout applies while the requester is mid-turn**: a timeout is not evidence
  that its native queue can be processed; the turn's end is, and the requester can still pull meanwhile.
- `turnActive` **"unknown"** for longer than `PULL_UNKNOWN_FALLBACK_MS` (10 minutes, counted from acceptance) →
  native fallback. The message then becomes `queued`, which means only that the runtime's queue took it; it
  becomes `observed` only on the runtime's own evidence, as for any message.

Before claiming, the fallback re-checks current permissions and content (§2.7), counting a hold as a refusal. A
refusal makes the reply `denied` with its text cleared. A reply whose text is already gone becomes `failed`. A check
that **throws** (a disk error) decides nothing: the reply stays waiting and is checked again next pass, and one
failing reply never holds up the others.

### 2.6 `get_replies({ message_id })`

Non-blocking; routing trust; every call passes the agent API's per-call checks (the grant still matches the caller,
the caller's access isn't revoked, the session is still eligible), plus the hierarchy check `send_message` makes
(a subordinate session is refused).

- `message_id` must be a message **the caller's session sent**. For any other id (made up, someone else's, in
  another project) the answer is the same: "No message with that id was sent by this session." Nothing else is
  revealed.
- Listed: replies with `reply_to = message_id`, addressed to the caller, from the session the request went to
  (at most 20: those waiting first, then the most recently handed over, so one whose answer was lost is listed
  again), in states `retrievable`, `retrieved`, `held`, `accepted`, `queued`, `observed`, `uncertain`. Never
  `denied`, `failed` or `expired` rows, and **never a reason** (reasons are written for the replier).
- **Text only for `retrievable` and `retrieved`.** A `held` reply shows only "waiting for the user's approval"; a
  native one only its state and "it arrives as your next message".
- **Retrieval** of a `retrievable` reply: the waiting lookups for every listed reply are made first; then **one
  transaction** re-reads each row, re-checks it (§2.7), does the CAS `retrievable → retrieved` with an audit entry
  `retrieve` (never text), and takes its text. Nothing in the answer comes from a copy read before a wait. A refusal
  → `denied`, text cleared, not listed.
- **Recovery** when the response was lost (a cancelled tool call, a dropped relay): a `retrieved` reply is
  returned again to the same session on any later call, after the same re-check and only while its text exists.
  It never starts a native delivery. A refused or purged recovery returns no text and leaves the state as it is.
- The answer includes the request's own state (`queued`: handed to the recipient's session, not yet seen in its
  conversation; neither state says the recipient has answered). A native reply's note says only what is known
  (`uncertain`: sent, arrival not confirmed).
- **Bounded, non-blocking polling.** The engine never waits. After 3 answers in a row with nothing new for a
  message, the answer carries `stop: true`: "Nothing new. Continue independent work, or end your turn: a reply that
  comes after your turn ends arrives as your next message." It never says so while a reply is still waiting to be
  handed over. Past 20 calls for one message in 10 minutes, calls are refused for a while (`retryAfterMs`) and
  nothing is read or written. Both counters are in memory only (at most 1000 entries).

### 2.7 What is re-checked before retrieval or fallback

Eligibility of both sessions is gathered before the transaction (as `approve()` does), and the replier is placed in
its **current** workspace. If the replier's session can't be checked now, nothing is decided (the reply waits): it
is never placed by its old workspace on that account. A replier that has ended keeps its recorded place, as today; inside the transaction, both sessions' place in the hierarchy (`placeNow`) and the guards
run against current state:

| Guard | Retrieval | Native fallback | Why |
|---|---|---|---|
| identified-sender | ✓ | ✓ | the replier's access not revoked, trust sufficient (not "still running": a reviewer that replied and exited still gets its answer delivered, as today) |
| enabled | ✓ | ✓ | messaging may have been turned off |
| not-self | ✓ | ✓ | can't change; harmless |
| recipient-visible | ✓ | ✓ | the requester still eligible and not revoked |
| project-authorization | ✓ | ✓ | a direction may have been removed |
| recipient-available | — | ✓ | applies only to native delivery (the requester is calling) |
| exchange-open | ✓ | ✓ | a stopped exchange delivers nothing more |
| content | ✓ | ✓ | the text must still exist and fit |
| return-channel | — | — | concerns the way back for an answer **to the reply**, checked when the reply was accepted and again on any later send; it doesn't bear on delivering this reply |
| reply-delivery | — | — | concerns how answers **to the reply** come back, checked when the reply was accepted |
| pair-approval | ✓ (hold = refusal) | ✓ (hold = refusal) | the user may have withdrawn the pair's approval |

Limiters don't run again: the reply's budget was reserved when it was accepted, and the native claim keeps its first
acceptance time, so a late fallback isn't charged to the sender's current minute.

### 2.8 Retention, purge, schema, events

- `retain` treats `retrievable` as unsettled (its row and text are kept), and keeps the request that a waiting or
  still-recoverable reply answers; `retrieved` follows content retention.
- Purge turns `retrievable` into `failed` ("Purged before it was retrieved.") and clears all text as today; a
  purged `retrieved` reply can't be recovered.
- Migration 9 adds the column and an index on `reply_to`; an older Agent Connector refuses the newer ledger instead
  of stranding `retrievable` rows.
- `message-event/1` gains the two `type` values (additive; events never carry text). The workbench labels them.

### 2.9 Participation instructions

The `send_message` and `get_replies` descriptions, the participation skill and the project bootstrap say: use
`reply_delivery: "pull"` only when you'll keep working in this turn and check for the answer; check with
`get_replies` at meaningful points, never in a sleep loop; when genuinely blocked, end your turn: the answer then
arrives as your next message.

### 2.10 Known limits, documented rather than engineered away

- A `retrieved` reply whose response was lost is recovered only if the agent calls `get_replies` again.
- A mid-turn steer in Codex no longer brings in a reply that is `retrievable` (it was never queued natively).
- After Claude Code's `/clear` the session id changes; replies held for the old id fall back natively to a session
  that no longer runs and fail, as replies to a closed session do today.
- The recipient side of the deadlock (a busy recipient doesn't see the request until idle) is not addressed;
  `get_replies` shows the requester that its request is still only `queued`.

## 3. Acceptance tests

Automated (`test/pull-replies.test.ts`, fake integrations; none of the core knows an agent):

1. Default native behaviour unchanged (the existing suites pass); without `reply_delivery`, replies dispatch at once.
2. Capability: `"pull"` from an integration without `get_replies` or `turnActive` is denied; nothing is dispatched.
3. Requester mid-turn → `retrievable`, dispatch never called; `get_replies` returns the text → `retrieved`; a later
   idle pass dispatches nothing.
4. Requester idle at acceptance → dispatched natively at once; `get_replies` shows the state, no text.
5. Turn ends without a pull → the next follower pass dispatches exactly once; `get_replies` then shows no text.
6. Exclusivity: retrieval first → no fallback; fallback first → no text; a second messenger on the same ledger
   (a restart) neither redispatches a `retrieved` reply nor returns text for a natively claimed one; a crash between
   the native claim and dispatch ends `uncertain`, never resent or retrieved.
7. No timeout while mid-turn; "unknown" falls back after 10 minutes, as `queued` (not `observed`).
8. Lost response: a second call returns the same text, starts no native delivery and writes no second `retrieve`.
9. Held reply: listed as awaiting approval without text; approved while the requester is mid-turn → `retrievable`.
10. Send again of a reply goes through the same branch.
11. Isolation: the replier, another session of the same project, a session of another project and a made-up id all
    get the same answer; denied replies are never listed and no reason is ever shown.
12. Re-check: replier revoked, direction removed, messaging off, exchange stopped, pair approval withdrawn →
    retrieval refused (`denied`, text cleared); the same on fallback; a reply with `require_reply` whose replier has
    closed is still retrievable (return-channel not re-run).
13. A reply to a `retrieved` message is accepted.
14. Purge while `retrievable` → `failed`; purge after retrieval → recovery returns no text; `retain` keeps
    `retrievable` rows and text.
15. Polling: `stop: true` after 3 answers with nothing new; refused with `retryAfterMs` past 20 calls.
16. A subordinate caller is refused; audit entries carry no text; the schema bump refuses a downgrade.
17. Tool listing: `get_replies` is offered to an integration that declares it and not to one that doesn't.

Live (disposable sessions only, never an ongoing one):

- **L1 Codex requester:** a fresh Codex thread sends a pull request to a fresh Claude Code session, keeps working,
  retrieves the reply with `get_replies` mid-turn; after its turn ends the rollout has no `client_id` for the reply.
- **L2 Claude Code requester:** the mirror; the plugin's `prompts/` folder never gets the reply.
- **L3 Turn ends first:** the requester ends its turn before the reply; the reply arrives once, natively, and
  `get_replies` afterwards reports it as native.

### Live results (2026-12-04)

Run against this branch's engine on its own data folder and ports (4391/4392), with a disposable git repository as
the project and only disposable sessions: `codex exec` threads, and headless Claude Code sessions (`claude -p`
with stream-json input, the plugin from a copy pointed at the test data folder, the relay given by `--mcp-config`).
No ongoing session, and not the user's engine, was messaged, changed or purged.

- **L1 passed.** Codex `01a2406c` sent `m-cabbe81a5504` (pull) to Claude Code `bb12dc6b`. The reply `m-5af789d02338`
  was accepted at 04:40:06 as `retrievable` (Codex mid-turn), and Codex's `get_replies` handed it over at
  04:40:25 within the same turn. No native delivery happened (audit: `send`, `retrieve`, then `retrieve-again` on
  Codex's later checks).
- **L2 passed.** Claude Code `8b56f701` sent `m-eefc3f5a1da7` (pull). Its first `get_replies` found nothing. The
  reply `m-e0b15aa12974` was `retrievable` 4 s later, and the second check retrieved it. It never arrived as a
  prompt afterwards.
- **L3 passed.** Claude Code `380ece91` sent `m-1c6728685bba` (pull) and ended its turn. The reply `m-3925dffc192c`
  was claimed natively at once (audit `deliver`, "native fallback: the requester isn't mid-turn"). It arrived
  once, as the session's next message, and became `observed`.
- Seen along the way, outside this change: a brand-new Codex thread's first one or two calls answer "No such Codex
  thread" until the engine has read its new rollout (a retry works). Running `codex exec` for tests also needs
  `AGENT_CONNECTOR_DATA` in Codex's own environment, so that the user's permission hook doesn't route to the
  user's engine, and needs `mcp_servers.agent_connector.env` for the relay.
