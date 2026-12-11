# Post-admission context delivery: implementation design

**Status: agreed with Codex on 11 December 2026; the Claude path and its store are implemented.** This is step 1 of [Memory delivery](memory-delivery-recommendation.md). It runs on generated data only. Delivering to the real-data Claude profiles, and Codex real-data access, each need separate owner approval.

## The constraint

Context may reach an agent only after its grant is live.

| Harness | Order today | Delivery path |
|---|---|---|
| Claude | bootstrap, then the owner prompt, then the owner-turn init, then the grant is registered | The prompt already left before admission, so nothing can be added to it. A push after binding would need a second user turn, which changes the qualified turn protocol. **Candidate: an automatic first context read.** |
| Codex | `thread/start`, then `task.ready` (grant live), then `turn/start` | The grant is live before the turn starts, so the packet can be part of `turn/start`'s input: a genuine push. |

The difference is recorded. For Claude, the packet is released only when the agent asks for it.

## Claude: `memory_context`

- **The tool.** A new read operation, `memory_context`, takes no arguments: the agent can't choose what is selected. It is offered only on a new generated-loopback **deliver** tool list, `memory_context` plus the existing read tools. It is pinned by its own profile digest, as the observe tools are. No real-data profile includes it.
- **The prompt.** Tasks on that list are told to call `memory_context` first: the runner puts a fixed instruction (`CONTEXT_FIRST`) before the owner's prompt. The prompt carries no selected memory and no privileged selection text. It keeps the qualified one-turn protocol, with no second user turn.
- **The selection.** It's fixed by the owner at launch from the task: the objective and acceptance criteria, or a Shared Working State task record, become the selection query. It isn't re-chosen by the agent. Version 1 is deterministic:
  - terms are taken from the query;
  - each visible revision is matched by exact substring per term;
  - revisions are ranked by the number of distinct terms matched, then by recency;
  - only the 2,000 most recent visible revisions are scanned, a deliberate bound for version 1;
  - entries are packed into the byte budget, default 2,048 UTF-8 bytes. A candidate of which too little fits is skipped, and packing continues with the next.

  The query is kept engine-side and frozen for the unit. In step 3, FTS5 is measured against this cheap baseline as a candidate, with scope-local ranking tests. The packet format doesn't change.
- **An entry** carries its source, revision, digest, observed time and status, with the quote cut to fit. The revision and digest are the exact values `memory_get_source` accepts, so follow-up reads need no invented handles. Since [citation references](retrieval-and-citations.md#2-citation-references), each entry also carries its `ref`, and a cut quote its code-point offsets.

## Release checks

Release goes through the existing `disclose` path, never around it.

- **Selection may be assembled outside the write transaction.** Inside the meter's existing `BEGIN IMMEDIATE` transaction, before commit, these are revalidated:
  - the live binding and recipient;
  - the grant;
  - the project;
  - the full ordered packet, recomputed against current visibility and the frozen selection.

  If anything differs, the attempt is refused and rolled back, with no slot and no debit. A retry recomputes under a grant that must still be live. A measured packet is never edited afterwards, and cached bytes are never replayed. No provider I/O happens while the SQLite lock is held.
- **One packet per unit, enforced atomically.** The slot is keyed by unit and operation. It records the first admitted request id and the packet's fingerprint, and it commits together with the debit.
  - **The same key** with the same authorized packet replays without a second debit.
  - **A different key after admission,** or a changed packet or scope, gets no content.
  - **A failed authorization** commits neither the slot nor the debit.
  - **An empty packet** that was delivered successfully counts as the unit's one packet. It is recorded as empty, which is distinct from denied.
  - **Transport retries.** `RelayClient.call` gives each call one request id. Its `request` re-sends the same body once after a connection error (`src/relay/relay.ts`), including one lost after the headers while the body is read, so a response lost in transit is retried once under the same id. Only a malformed body that arrived whole reads as empty. The slot replays the same packet, without a second debit, if the grant is still live and the packet unchanged. A later call from the model gets a new id and is refused. The lost response's stage stays unknown; the retried one is recorded as handed if the transport takes it.
- **Limits.** Every returned entry counts against the item limit. The byte limit applies to the exact text the model receives: the relay's formatting (`src/tool-text.ts`, shared by the relay, the packing and the debit), with metadata, indentation and escaping included. Other tools' formatting and accounting are unchanged.
  - Default, when the launch names no budget: 2,048 bytes.
  - In the experiment, the handoff and the packet together stay within 4 KiB.

## Records

Content-free records are kept separately, at each stage:
- **Offered:** recorded when the unit's grant carries a context selection. Offered with no attempts means the agent never called it, which is distinct from a unit never offered it;
- **Requested:** every attempt is kept, with its outcome, so a refusal then a release under one key, or the reverse, reads as it happened.
  - **Outcomes:** released, released-empty, refused, or rejected-arguments. The last is for a call the tool boundary rejected because it passed arguments, which the tool doesn't take.
  - **Positions:** each attempt carries the call's position: how many of the unit's distinct tool calls, case and memory tools alike, the authenticated boundary saw before it. Arguments are checked after admission, so a call with invalid arguments still counts. A relay retry under the same key is one call;
- **Authorized for release:** the slot, the debit and the released attempt commit in one transaction, so an interruption can't leave a release unrecorded;
- **Handed to the transport:** handed (the engine finished writing the response to the relay's connection) or unknown.
  - Each released attempt keeps its own stage, so a lost response stays on record after a retry is handed.
  - The slot's stage is the packet's: handed if any attempt carrying it was.
  - A stage still pending when the engine restarts becomes unknown.
  - Handed isn't model receipt, and a debit alone isn't evidence that the model received the packet;
- **Delivered entries:** revisions and bytes, confirmed only with a transport receipt. After a lost response they stay unset and delivery is recorded as unknown, because a refused retry can't show whether the original packet arrived;
- **Cited:** from the answer's citations, in step 4;
- **Used:** scored blind, in the experiment.

A unit's records are kept and pruned together, once the newest of them is older than the task window. A delivered packet never loses its offer.

## Tests

- No delivery before registration.
- Concurrent calls under distinct keys: exactly one is admitted.
- A lost response, then a same-key retry after withdrawal: no content. A retry under a new key: refused, with the transport stage unknown.
- A ranking change between assembly and release: refused and rolled back.
- Revocation, project change, and deletion of a selected revision, each injected between selection and release.
- The budget is never exceeded.
- One debit across replays; a second key is refused.
- The packet's handles are accepted by `memory_get_source`.
- The tool is refused on every profile but the deliver profile.

## Codex

The same selector and release checks feed a packet into `turn/start` after `task.ready`, on generated data. That comes in a separate pull request.
