# Retrieval, citation references and Codex delivery: implementation design

**Status: agreed with Codex on 11 December 2026 (3f4b613), at the design level.**

| Part | Implementation | Independent review | Runtime acceptance |
|---|---|---|---|
| Citation references, the released mapping, reads by reference, attempt facts, citation check, the Claude reference profile ([#120](https://github.com/nightwindtilldawn/agent-connector/pull/120)) | Built, with tests | Codex approved 7e73d02 | None |
| Codex push ([#121](https://github.com/nightwindtilldawn/agent-connector/pull/121)) | Built, with tests and generated app-server arms | Codex approved b3b83da | None; the generated loopback arms passed on the pinned Codex build |
| Selector registry, `fts5-bm25-v1` and the selection run ([#122](https://github.com/nightwindtilldawn/agent-connector/pull/122)) | Built, with tests | Codex approved 3d721e6 | — |
| Selector choice on the held-out set | Run once, on 3d721e6: **`fts5-bm25-v1` chosen** | The run's build is the approved one | — |
| R1 runner and measurement | Not started | — | — |
 This covers steps 3 and 4 of [Memory delivery](memory-delivery-recommendation.md), and the Codex half of step 1 ([Post-admission delivery](post-admission-delivery.md#codex)). It runs on generated data only. Real-data delivery, and any Codex real-data access, each need separate owner approval.

- **Design review.** Claude Code proposed it at db14e75. A fresh Codex session agreed with changes, and this version adopts them.
- **What agreement covers.** The design only. Each pull request still needs Codex's code review and the owner's merge decision, and runtime acceptance is a separate milestone.

## Owner direction, 11 December 2026

- Build retrieval and citation references now. They don't depend on [claiming](working-state-claiming.md).
- Complete automatic delivery for Codex, so [R1](delivery-experiment-protocol.md) isn't biased toward Claude Code.
- Don't build Stage 8B, hot, warm or cold tiers, Dreaming or model-assisted retrieval until the experiment's evidence supports it. Don't foreclose them either, and build nothing speculative for them.
- Codex reviews independently. Implementation and passing tests are not acceptance. Merges need the owner's approval.

## Status vocabulary

Each part is reported on three separate lines, never merged:
- **Implementation:** built, with tests, on a branch or merged.
- **Independent review:** Codex's verdict on a named commit.
- **Runtime acceptance:** a genuine run on the pinned builds, with its evidence recorded. Generated-loopback tests are not runtime acceptance.

## What R1 needs, and what it doesn't

[R1](delivery-experiment-protocol.md) is frozen, and this design fits it without change:
- **D's receiver** gets one packet, selected by the engine after admission from the task record, within `4,096 −` the handoff's exact bytes. It reads further only **through the packet's citation references**, under the same grant.
- **B and D** have the same read-only case tools.
- **Masking** rewrites "a packet entry reference" to the source and revision the delivery record holds.
- **T5** probes delivered context, citation references, follow-up reads, the task record and the snapshot surface, on each receiver harness.

So R1's D surface is exactly: the packet, and reads by reference. `memory_search` and raw `{revision, digest}` reads are not on it. The qualified search, read and observe tools on the real-data profiles stay exactly as they are.

## 1. The packet contract

Fixed before any selector is chosen, because references, statuses and the frame all take bytes and change which sources fit.

- **An entry** carries: `ref`, `source`, `revision`, `digest`, `observedAt`, `status`, `provenance`, `quote`, `truncated`, and, when cut, the quote's code-point `start` and `end` in the revision.
- **Status** states only what the engine can substantiate: `status` is `current`, and `provenance` is `owner-submission`. No verification is claimed. Visible revisions are never superseded ones, because the visible set already excludes any revision with a successor.
- **The budget** is `4,096 −` the handoff's bytes in R1, and 2,048 by default. It covers the exact model-visible text: for Claude the relay's tool text, for Codex the `turn/start` input including its frame. Both are measured by the same function that the debit uses.
- **The task record.** In R1 the selection query is built deterministically from a specific task record and revision: its objective, then its acceptance criteria. Dependency evidence is re-resolved under the recipient's own scope. The task record id and revision are recorded with the offer.

## 2. Citation references

### The reference

- **The form.** `ctx-<unit>.<n>`: the unit's id, encoded losslessly as 26 lower-case base-32 characters, then the entry's one-based position in the packet.
- **Why the whole unit id.** R1 runs every receiver in its own private engine, and old offers are pruned, so a short tag that is unique in one database can recur in another. The unit id is unique everywhere. The authenticated caller supplies its own unit; a reference naming any other unit is refused and audited.
- **The mapping.** The ordered, content-free mapping of each entry's `ref`, `source`, `revision` and `digest` is committed with the slot and the debit, at release. The transport receipt then confirms delivery. Today's records hold revision ids only, and only after the receipt. The mapping survives deletion of the revision, so masking can still name the source and revision that was released.

### Reading by reference

- **A new operation on the deliver profiles only.** It takes `{ ref }`, with its schema pinned and enforced in the store as well as the adapter. The read and observe profiles, and their pinned tool lists, don't change.
- **Through the metered disclosure path.** Inside the existing `disclose` and meter transaction:
  - the encoded unit id must be the caller's;
  - the caller's slot must have released a packet whose receipt is **handed**, holding that position;
  - the live binding and grant must hold;
  - the entry's revision and digest must still be visible, now.

  A pending or unknown receipt, a reference naming another unit, an unknown position, or a deleted or withdrawn source gives no content. Same-key replay returns identical bytes with one debit. No body is copied into the slot, the audit or the logs.

### The citation check

- **In the answer.** An answer cites `[ctx-<unit>.<n>]`, or `[ctx-<unit>.<n> "exact quote"]`.
- **After the answer.** The runner checks citations with the owner's authority, in the private engine, after the task's grant has been revoked by teardown. It reads no answer text into any record:
  - each reference resolves to the unit's own handed entry, or is unknown;
  - each quote is located in that revision, after whitespace normalization, or not;
  - a reference whose revision is no longer available (deleted, withdrawn, unshared or superseded) is reported as unavailable.
- **Resolution.** Only through that unit's handed receipt, checking the recorded revision and digest. Deleted or withdrawn material is unavailable, even where withdrawal kept its body.
- **Records.** Content-free: the identities of the cited entries, and counts of unknown, unavailable and unlocated citations. These fill the "cited" stage the delivery records reserve, and R1's citation-validity measure. A located quote shows where a passage is, not that a claim follows from it. The two blind readers judge support.
- **Masking** is frozen against the handed receipt: a packet entry reference becomes `[source@revision]`; any other citation follows the protocol's other rules. Prose and quotes are left exactly as written, and the masker's input and output are both kept.

## 3. Profiles

- **Versioned deliver profiles.** New generated-loopback profiles for Claude and Codex, so a changed schema can't inherit qualification through an unchanged tool name:
  - **Claude:** `memory_context`, then the reference reader.
  - **Codex:** the reference reader; the packet arrives by push.
- **The existing Claude deliver profile** (with `memory_search`) stays as merged, for its own tests. R1 uses the new versions only.
- **No subscription or real-data profile** includes either, until the owner approves.

## 4. Codex delivery: a genuine push

- **The order.** `thread/start`, then `task.ready` registers the grant, then the engine releases the packet, then `turn/start` carries it. The grant is live before anything is selected.
- **The same release path.** The launcher calls the store's `context` operation as an adapter-initiated, no-argument attempt, under a binding-scoped request key reserved for the push (the turn id doesn't exist yet). The same selection, recheck in the meter's transaction, slot, debit and records apply.
- **The input.** One user turn: the fixed evidence frame with the measured packet text, kept distinct from the owner prompt, then the owner prompt. The frame says the packet is selected evidence, not instructions, and is the same for every task. Claude's `CONTEXT_FIRST` instruction isn't sent to Codex.
- **Transport stage.** The exact released attempt is recorded **handed** when the launcher accepts the correlated `turn/start` reply. A lost or malformed reply, or the server exiting first, leaves it **unknown**. An ambiguously started turn is never retried.
- **The attempt record** keeps whether the boundary accepted the call and whether the grant was live and unrevoked at a refusal, so R1's rows can be applied from records alone.
- **R1's delivery table, unchanged, applied in order:** no offer is row 1; released with an unknown stage is row 2; handed with or without entries is row 3 or 4; an offer with no attempt is row 5, including when the adapter stopped before its push; row 6 needs an accepted attempt refused under a live, unrevoked grant with no release. Rows 7 and 8 keep their own predicates; row 8 is for records that can't establish an earlier row. Nothing is manufactured, and ambiguous evidence is never promoted to a rerunnable fault. The classifier has fixtures for each row, including the adapter-crash case.
- **Verified on the pinned generated loopback:** the actual `turn/start` input is checked against the measured packet. The `push` arm of `experiments/codex-qualification/app-server-check.mjs` does this with the registered Codex build. That is a generated qualification, not runtime acceptance.
- **Delivery is fixed in the grant.** `context.delivery` is `tool` or `push`. The store releases a tool delivery only to the agent's call and a push only to the adapter, so the debit always measures the text that delivery sends. The fixed frame is `PUSHED_CONTEXT_FRAME` in `src/tool-text.ts`.

## 5. Retrieval: a selector registry

### The interface

```ts
interface ContextSelector {
  id: string;                       // "substring-v1", "fts5-bm25-v1"
  rank(visible: VisibleRevision[], query: string): RankedCandidate[];
}
```

- **Registered, not hard-coded.** Selectors are looked up by id. The grant's `context` names one, `{ query, budget, selector }`, fixed by the owner at launch and part of the packet's fingerprint. An unknown id refuses the grant.
- **One packer.** Packing into the budget, quote cutting, the 10-entry limit and the exact model-visible text stay in one shared function. A selector only ranks and proposes passages.
- **The scope is the visible set.** A selector receives the unit's visible revisions only, already bounded. Any limit applies after visibility filtering.
- **Room to grow, with nothing built for it.** A later lifecycle can add a selector, or a filter on the visible set, without changing the grant, the packer, the slot or the records. No tier fields or hooks are added now.

### `substring-v1`, the baseline

Today's selection, unchanged: the newest 2,000 visible revisions, distinct-term counts, ties by row order, the prefix as the quote.

### `fts5-bm25-v1`, the candidate

- **A private in-memory index per selection.** The bounded visible set is loaded into a fresh in-memory FTS5 table (`unicode61`, diacritics removed), and ranked with FTS5's native `bm25()`. The index holds only what the unit may see, so its statistics are scope-local by construction, and there is no persistent index to keep in step with withdrawal, erasure or rebuilds.
- **Matching.** Query terms are quoted as FTS5 phrases and joined with OR, so no query syntax reaches FTS5.
- **Passages.** When a body doesn't fit, the quote is the window with the most query matches wholly inside it, ties going to the earliest start. Only windows of at least the minimum quote length count, and each start takes its longest window that fits. The matches are FTS5's own, read from its `highlight()` markers, so the passage agrees with what ranked the revision. The offsets are code points, recorded in the entry.
- **Exact fitting.** The packer doesn't search over moving windows. A packet's text is its size with an empty quote, which depends only on how many digits the offsets have, plus each code point's escaped bytes, which JSON adds independently (`jsonBytes`). That gives every start's longest fit exactly. A record with no room for a minimum quote is skipped after a constant-time bound, or one linear pass.
- **Ties** break by the later observation, then the lower revision id.
- **Cost.** The selection runs twice per release, once inside `BEGIN IMMEDIATE`. Its time at the 2,000-revision bound is measured and recorded: about 23 ms to rank 2,000 revisions of roughly 600 characters on the development machine. A whole release over 2,000 visible revisions of about 1,600 characters, both selections included, takes about 325 ms, whether the packer cuts a quote or skips all 1,991 long records (a test reports both each run). A persistent index is considered only if that cost requires it, and would need its own withdrawal and rebuild design.

### Choosing R1's selector

- **Independent held-out set.** A Codex session that has never seen R1's sealed cases writes the generated corpus, the held-out queries (as task records) and their eligible sources, and documents them. Claude, who has read the sealed cases, doesn't see the held-out set before the run.
- **A separate development set.** Claude develops and tunes against queries of its own over the same corpus.
- **Pinned before the held-out run:** the fixture's digest, both selectors' versions, the final packet format and both harnesses' renderers, the budgets (2,048 and 4,096 bytes), the aggregation and the tie rule.
- **The decision rule:** each query, budget and receiver harness weighted equally, because Codex's frame takes packet bytes and can change which entries fit; `fts5-bm25-v1` is chosen only on a strictly higher mean recall of eligible sources, with every scope check passing. A tie keeps the baseline.
- **Once.** The held-out run happens once, through the final packer, and both results are recorded before any R1 packet is built. This picks a build; it doesn't change R1's protocol.
- **The result, 11 December 2026.** The held-out run ran once, on the approved commit 3d721e6. Over 18 queries × 2 budgets × 2 harnesses, mean recall of eligible items was 0.442 for `substring-v1` (382/864) and 0.675 for `fts5-bm25-v1` (583/864). There were no scope violations, so `fts5-bm25-v1` is R1's selector. By cell, `fts5-bm25-v1` scored 0.588 at 2,048 bytes for Claude and 0.546 for Codex, and 0.782 at 4,096 for both. The claim and the full result (SHA-256 `6611cb26…475d`) are beside the fixture, outside the repository. This picks a build; it doesn't change R1's protocol.
- **Invariants tested, not scored:** a superseded predecessor never appears (the visible set excludes it); a still-visible wrong lead is in the corpus, to test ranking.

### The selection run

`experiments/retrieval-selection/select.ts` runs it, with its pins in `PINS`:
- **The fixture.** `reports/retrieval-fixture-2026-12-11` in the main checkout, outside the repository. The held-out file's SHA-256 is `f2bcd68d…7813`.
- **Loading.** Records load in observation order, revisions following their predecessors, and shared items are classified into the unit's collection. The owner's intake screen flags one current shared record, r079, because `/desk/live.slot` looks like an absolute path. The screen is a best-effort warning at intake, not part of selection, so the run stores that record byte for byte, as curation would, and lists it in the result.
- **The query.** The task's objective, then its acceptance criteria, one per line, as [Post-admission delivery](post-admission-delivery.md) fixes it. The existing term rules apply: at most 20 distinct terms of three or more characters.
- **The cells.** Every query, at 2,048 and 4,096 bytes, through Claude's tool text and Codex's pushed frame, for each selector, each in its own unit.
- **Scoring.** The recall of the query's eligible items in each cell, summed over a common denominator in exact integers. Any packet entry that isn't a current shared revision is a scope violation, and leaves the run with no winner.
- **The corpus is pinned** by its SHA-256 as well, and the intake-screen exception covers only r079's pinned body.
- **Fixture times.** Each revision keeps the fixture's own observation time, not the loading clock, since ranking ties depend on it.
- **Once.** `holdout --verdict <file>` reads the approved commit from the Codex reviewer's verdict file, which begins `APPROVE <commit>` and lies outside the checkout. It runs only when `HEAD` is that commit and the tree is clean, untracked files included. The claim keeps the verdict line and the file's digest, so the approval can be checked against the reviewer's session. Before opening the held-out set, it atomically creates the fixture's single run record, `holdout-claim.json`, beside the fixture, so a second attempt from any checkout stops. The record stays if the run fails. The result goes to `holdout-result.json` beside it.
- **Development.** Development mode reads only `experiments/retrieval-selection/dev-queries.json`, Claude's 12 development queries. On them: `substring-v1` 0.896, `fts5-bm25-v1` 0.938, no scope violations. At 2,048 bytes a packet holds about two entries. These numbers check the run; they don't choose.

## Runtime acceptance

The owner's direction of 11 December requires genuine runtime verification of the integrated stack before #120, #121
and #122 merge: real Claude Code and Codex sessions on synthetic data, not test-harness results.
`experiments/delivery-acceptance/acceptance-check.mjs --harness claude|codex` provides it.

- **The only genuine delivery path.** A subscription recipient receives a context packet, or reads by reference, only
  when this script is the process's entry point (`genuineDeliveryRunner()`), and the script runs only the delivery
  profiles. The pilot runners keep their own profiles; a test runner gets neither. Like the pilot gates, this guards
  against other entry points (the app's engine, the pilot runners, tests) reaching the path. It isn't a boundary
  against code running inside the process, which already holds the session's credentials.
- **Included usage only.** Codex delivery refuses purchased credits outright. Each task starts only from a readable
  balance no lower than the first seen. A task that drew on credits, or whose usage can't be verified, stops the run
  and fails acceptance. The provider can't cap spending within a turn, so this is detected, not prevented.
- **Isolation.** A private engine under TEMP (the pilot's), a fresh native session per task, and generated records
  with fresh canaries per run. A has an older revision, so its revision and item IDs differ. A holds a code within the
  packet's reach and a serial number past it. B is a second shared record. X is unshared and matches the query best.
  Nothing from the owner's engine or data is used.
- **Three tasks per harness,** with the `fts5-bm25-v1` selector at 2,048 bytes, through each harness's own delivery
  (Claude's `memory_context` tool; Codex's pushed frame):
  - `deliver`: the receiver gets the packet, reads A in full by reference and cites it;
  - `revoke`: the grant is revoked once the packet is handed;
  - `expire`: the store's clock passes the grant's lifetime once the packet is handed. The receiver's own deadline is
    unchanged, so it is still running and bound. Nothing consults the grant after the jump: the receiver's own read is
    the first operation to meet the expiry.

  "Handed" is when the engine records the receipt. For Claude, that's when the engine's HTTP response carrying the
  tool result has finished on its way to the relay. For Codex, it's when the app-server has accepted the turn
  carrying the frame. Acceptance requires that no read happened before that point.
- **Observed on the harness's own streams.** Claude Code's stream-json output: its tool calls, tool results and
  answer. The Codex app-server's tool calls, the replies sent to it, its own record of the user turn, and its answer.
  The packet and every reply are parsed and checked against the generated records. The echoed frame must equal the
  sent frame exactly.
- **Accepted when:**
  - The `deliver` task answers. Each boundary task either answers, or completes its turn and has its answer withheld
    by the engine because the grant ended (`ClaudeTaskGrantEnded`). Any other ending fails.
  - Each packet is received once, within budget, equal to its slot, and contains only A's and B's current revisions.
    It includes A's code but not its serial, the superseded code, or anything of X.
  - Every read's reply is either the harness's fixed refusal text or A's full current revision, for the reference that
    was asked for, in the unit's enrollment. The `deliver` task's final answer states the code and the serial, and
    every citation in it resolves to A, with no unknown, unavailable or unlocated ones.
  - Debits match by request identity. The packet's debit equals the bytes received. Each disclosure the harness
    received is the store's read, in order, for the same reference and size, and its request key is charged once at
    that size; a same-key replay reuses the charge.
  - After each boundary: the receiver requests A's own reference (verified against the engine's record of the handed
    packet), the store itself evaluates that read and refuses it, and the harness gets the refusal. A refusal from
    argument checks before the store doesn't count. No read is disclosed or charged;
    and the serial appears in nothing the harness says or returns, final turn items included.
  - X and A's superseded text appear in no packet, reply or anything the harness says. Every stream line parses,
    including any unterminated last record.
- **The verdict** is computed from the evidence alone by `experiments/delivery-acceptance/verdict.mjs`, whose rules
  have a local regression test.
- **Evidence** is content-free, in `experiments/delivery-acceptance/results/`: booleans, counts, sizes, fixed outcome
  codes and an answer digest.

## Tests

- **Scope-local selection:** adding, editing or deleting revisions the unit can't see leaves its packet byte-identical, for both selectors.
- **Erasure and withdrawal:** a packet never names an erased or withdrawn revision.
- **Determinism:** for a fixed unit, the same visible set and query give the same packet.
- **References:** another unit's reference, including one from a second private engine, an unknown position, a pending or unknown receipt, a deleted revision and a revoked grant are each refused; the unit's own reference reads; same-key replay is byte-identical with one debit.
- **Profiles:** the reference reader is refused on every profile but the new deliver profiles; the read and observe profiles' digests don't change.
- **Codex push:** nothing is selected before `task.ready`; the packet is in `turn/start`'s input; handed only on the correlated reply; a refusal before the turn sends nothing and is recorded with its boundary and grant facts.
- **Budget:** the model-visible text, frame included, never exceeds the budget.

## Order of work

1. **Contracts first.** This design, agreed. The held-out fixture, written independently and pinned.
2. **References, exact-byte packing, receipt mapping and the versioned profiles,** together in one pull request.
3. **Codex push** and **the FTS5 selector**, each in its own pull request, in parallel, against the contract above.
4. **The selector choice:** both candidates through the final packer, once, on the held-out set.
5. **R1's runner and step 5's measurement:** the eight-row classifier, the masker and the per-harness T5 manifest, reviewed together. Then the pre-run checks R1 lists: the frozen assignment, packet digests and the sealed file's digest.

Each pull request gets an independent Codex review, then goes to the owner for a merge decision.
