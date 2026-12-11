# Post-admission context delivery: implementation design

**Status: implementation design within approved scope, 11 December 2026.** This is step 1 of [Memory delivery](memory-delivery-recommendation.md). It runs on generated data only. Delivering to the real-data Claude profiles, and Codex real-data access, each need separate owner approval.

## The constraint

Context may reach an agent only after its grant is live.

| Harness | Order today | Delivery path |
|---|---|---|
| Claude | bootstrap, then the owner prompt, then the owner-turn init, then the grant is registered | The prompt already left before admission, so nothing can be added to it. A push after binding would need a second user turn, which changes the qualified turn protocol. **Candidate: an automatic first context read.** |
| Codex | `thread/start`, then `task.ready` (grant live), then `turn/start` | The grant is live before the turn starts, so the packet can be part of `turn/start`'s input: a genuine push. |

The difference is recorded. For Claude, the packet is released only when the agent asks for it.

## Claude: `memory_context`

- **The tool.** A new read operation, `memory_context`, takes no arguments: the agent can't choose what is selected. It is offered only on a new generated-loopback **deliver** tool list, `memory_context` plus the existing read tools. It is pinned by its own profile digest, as the observe tools are. No real-data profile includes it.
- **The prompt.** Tasks on that list are told to call `memory_context` first. Whether the agent did, and before which other calls, is recorded by shape only.
- **The selection.** It's fixed by the owner at launch from the task: the objective and acceptance criteria, or a Shared Working State task record, become the selection query. It isn't re-chosen by the agent. Version 1 is deterministic:
  - terms are taken from the query;
  - each visible revision is matched by exact substring per term;
  - revisions are ranked by the number of distinct terms matched, then by recency;
  - entries are packed into the byte budget, default 2,048 UTF-8 bytes.

  Step 3 replaces this selector with FTS5 and its scope-local ranking tests. The packet format doesn't change.
- **An entry** carries its source, revision, digest, observed time and status, with the quote cut to fit. The revision and digest are the exact values `memory_get_source` accepts, so follow-up reads need no invented handles.

## Release checks

Release goes through the existing `disclose` path, never around it.

- **Immediately before release, recheck:**
  - the live grant and its recipient;
  - the project still current;
  - each selected revision still visible;
  - the meter.

  A revision deleted or erased during assembly is dropped. A revoked grant releases nothing.
- **One debit.** Each unit gets one packet, debited once and idempotent by request key. A replay with the same key returns the same release decision under the live grant. A second packet under a new key is refused, so both experiment arms keep equal budgets.

## Records

Content-free records are kept separately:
- **Delivered:** entry revisions and bytes;
- **Cited:** from the answer's citations, in step 4;
- **Used:** scored blind, in the experiment.

## Tests

- No delivery before registration.
- Revocation, project change, and deletion of a selected revision, each injected between selection and release.
- The budget is never exceeded.
- One debit across replays; a second key is refused.
- The packet's handles are accepted by `memory_get_source`.
- The tool is refused on every profile but the deliver profile.

## Codex

The same selector and release checks feed a packet into `turn/start` after `task.ready`, on generated data. That comes in a separate pull request.
