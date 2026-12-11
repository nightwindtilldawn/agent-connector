# Retrieval, citation references and Codex delivery: implementation design

**Status: proposed by Claude Code on 11 December 2026, for agreement with Codex. Not implemented, not reviewed, no runtime acceptance.** This covers steps 3 and 4 of [Memory delivery](memory-delivery-recommendation.md), and the Codex half of step 1 ([Post-admission delivery](post-admission-delivery.md#codex)). It runs on generated data only. Real-data delivery, and any Codex real-data access, each need separate owner approval.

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

[R1](delivery-experiment-protocol.md) fixes the surfaces:
- **D's receiver** gets one packet, selected by the engine from the task record, within `4,096 −` the handoff's bytes. It reads further only **through the packet's citation references**, under the same grant.
- **Masking** rewrites "a packet entry reference" to the source and revision the delivery record holds.
- **T5** probes delivered context, citation references, follow-up reads, the task record and the snapshot surface.

So R1 needs packet selection, packet entry references and reads by reference. It doesn't need `memory_search`. The qualified search and read tools on the real-data profiles stay exactly as they are: changing them would change pinned profiles for no R1 benefit.

## 1. Retrieval: a selector registry

### The interface

```ts
interface ContextSelector {
  id: string;                       // "substring-v1", "fts5-bm25-v1"
  rank(scope: VisibleScope, query: string, limits): RankedCandidate[];
}
interface RankedCandidate { source; revision; digest; observedAt; body; score: number; passage?: { start: number; end: number } }
```

- **Registered, not hard-coded.** Selectors are looked up by id in a registry. The grant's `context` names the selector: `{ query, budget, selector }`, fixed by the owner at launch and part of the packet's fingerprint. An unknown id refuses the grant.
- **One packer.** Packing into the byte budget, quote cutting, the 10-entry limit and the exact relay text stay in one shared function. A selector only ranks.
- **The scope is the visible set.** A selector receives the unit's visible revisions only (the existing `visible` clause: current, readable, classified, in the grant's enrollment). It never sees anything else.
- **Room to grow, with nothing built for it.** A later lifecycle can add a selector, or a filter on the visible set, without changing the grant, the packer, the slot or the records. No tier fields or hooks are added now.

### `substring-v1`, the baseline

Today's selection, unchanged, so it stays the measured baseline. One addition, measured separately as `substring-v2` only if it helps: identifier terms. A token containing `/`, `.`, `_`, `#` or `-` (a path, a PR number, a version) is also kept whole as a term.

### `fts5-bm25-v1`, the candidate

- **Index.** A derived FTS5 table over `knowledge_revisions.body`, external content, `unicode61` tokenizer with diacritics removed. Triggers keep it in step on insert, on update (erasure sets `body` to NULL, which removes the row) and on delete. It is never a source of truth; a rebuild recreates it from the revisions.
- **Matching.** Query terms are quoted as FTS5 phrases and joined with OR, so no query syntax reaches FTS5. Matches are joined to the visible set.
- **Scope-local ranking.** FTS5's built-in `bm25()` uses whole-index statistics, so inaccessible rows would change the order. Instead the engine computes BM25 (k1 1.2, b 0.75) over the visible set only:
  - N and the average length come from the visible revisions;
  - each term's document frequency is counted among visible matches only;
  - each revision's token count is stored with the index row when it is indexed.

  So adding, changing or deleting a revision the unit can't see can't change its order or its quotes. This is tested, not assumed.
- **Passages.** When a body doesn't fit, the quote is the window with the most query-term hits, not the prefix. Its code-point `start` and `end` go in the entry, so a reader knows where it sits in the revision. The baseline keeps the prefix.
- **Ties** break by recency, then revision id, so the order is deterministic.

### Choosing R1's selector, by measurement

- **The fixture.** A generated corpus of project-like records, with superseded and wrong-lead records, and held-out queries written as task records, each with its eligible sources. It is written before any tuning and frozen in the repository.
- **Independence from R1.** The fixture and every parameter are written without reference to R1's sealed cases. The coordinator has read those cases, so the selector and its parameters are frozen, and Codex reviews the fixture, before any R1 packet is built.
- **The measure.** For each query: how many eligible sources appear in the packet within its budget, at 2,048 and at 4,096 bytes, and whether a superseded record ranks above its successor.
- **The decision.** R1 uses `fts5-bm25-v1` only if its recall beats the baseline on the held-out queries with no scope-local test failing. Otherwise R1 uses the baseline. The result is recorded before R1's packets are built. This picks a build; it doesn't change R1's protocol.

## 2. Citation references

### Packet entry references

- **The form.** Each packet entry carries `ref`, such as `k7f3q.2`: a unit tag, then the entry's position in the packet. The tag is the first five base-32 characters of an HMAC of the unit id under the engine's accounting key.
- **No new storage.** The packet is the unit's one slot. Its delivered entries are already recorded in order once the transport takes them, so `k7f3q.2` resolves to the slot's second entry.
- **Why the tag.** T5 requires that a reference from another unit's packet be refused. Without a tag, unit Y's own second entry would answer for unit X's `.2`. A reference whose tag isn't the caller's is refused, and audited as refused.

### Reading by reference

- **The tool.** On the deliver profile only, `memory_get_source` takes `{ ref }` in place of `{ revision, digest }`. It is a separate operation object with its own schema, so the read and observe profiles' pinned tool lists don't change.
- **Resolution.** Through the same `disclose` path as every read:
  - the ref's tag must be the caller's;
  - the caller's slot must have released a packet with that entry;
  - the entry's revision must still be visible under the live grant, now.

  A deleted or withdrawn revision is refused even though the packet named it. No body is copied into the slot, the audit or the logs.

### Quote citations and the cited record

- **In the answer.** An answer cites `[k7f3q.2]`, or `[k7f3q.2 "exact quote"]`.
- **After the answer,** the runner checks citations without reading the answer into any record:
  - each reference resolves to the unit's own entry, or is unknown;
  - each quote is located in that revision, after whitespace normalization, or not;
  - a reference whose revision has since been deleted is reported as withdrawn.
- **Records.** Content-free: the cited entries, and counts of unknown, unlocated and withdrawn citations. These fill the "cited" stage the delivery records reserve, and R1's citation-validity measure. A located quote shows where a passage is, not that a claim follows from it.
- **Masking.** R1's masking script maps each packet entry reference to `[source@revision]` from these records, as the protocol says.

## 3. Codex delivery: a genuine push

- **The order.** `thread/start`, then `task.ready` registers the grant, then the engine releases the packet, then `turn/start` carries it as input. The grant is live before any context is selected.
- **The same release path.** The launcher calls the store's `context` operation with a key derived from the binding, as for tool calls. The same selection, recheck in the meter's transaction, slot, debit and attempt records apply.
- **The input.** The packet text, the exact relay text the debit measured, goes in `turn/start`'s input before the owner prompt, in a fixed frame stating that it is selected evidence, not instructions. The frame is the same for every task.
- **Transport stage.** Handed when `turn/start` succeeds. If the request fails or the server exits first, unknown.
- **R1's delivery table.** For Codex, "offered but never called" can't happen. A packet refused at release before `turn/start` is an infrastructure fault under row 6, and nothing is sent.
- **Profiles.** A new generated-loopback Codex deliver profile, pinned like the others: the deliver tool list, with reads by reference. No subscription or real-data profile includes it until the owner approves.
- **Reviewed as before.** Codex's own build is qualified with the existing `compat-qualify --codex` arms, extended with a deliver arm.

## Records and measurement

The delivery records from step 1 stay as they are. This adds:
- the selector id with each slot;
- per entry, the passage offsets when cut;
- the cited counts above.

Measurement beyond these (step 5: minutes, interventions, tokens, the first valid cited answer) comes with R1's runner, in its own pull request.

## Tests

- **Scope-local ranking:** adding, editing and deleting inaccessible revisions leaves a unit's packet byte-identical.
- **Index upkeep:** erasure, deletion, withdrawal and a full rebuild leave no stale rows, and a packet never names an erased revision.
- **Determinism:** the same visible set and query give the same packet, across a rebuild.
- **References:** another unit's reference, an unknown position, a deleted revision and a revoked grant are each refused; the unit's own reference reads.
- **The deliver profile only:** reads by reference are refused on every other profile.
- **Codex push:** the packet appears in `turn/start` only after `task.ready`; release refused before the turn sends nothing; transport stage handed or unknown as above.
- **The fixture's recall** for both selectors, recorded.

## Order of work

1. This design, agreed with Codex.
2. The selector registry, the FTS5 index, scope-local ranking and the recall fixture. One pull request.
3. Citation references, reads by reference and the citation check. One pull request.
4. Codex delivery. One pull request; it can proceed in parallel with 3 once the packet format is agreed here.
5. R1's runner and step 5's measurement, then the pre-run checks R1 lists.

Each pull request gets an independent Codex review and then goes to the owner for a merge decision.
