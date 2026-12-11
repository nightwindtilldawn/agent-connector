# Revised memory delivery: roadmap recommendation

**Status: proposed, 11 December 2026. Not approved.** Claude Code drafted this for joint review with Codex, at the owner's request. It changes no approved scope until the owner decides.

## Why

The Stage 8A acceptance pilot was implemented and evaluated, and it did not pass its effectiveness targets. The owner accepted that negative result. [Pilot results](stage-8a-pilot-results.md) This document doesn't reinterpret it. It draws on the measurements the pilot recorded:

- **Receivers didn't use pull-based memory.** Across the four condition C receivers there was one memory search and no reads. The marked spans existed but were almost never seen.
- **Exact-substring search found little.** In the case 1 diagnosis, 24 of 29 searches matched nothing.
- **Agents invented handles.** All seven refused reads used revision handles the preparer had made up, never ones its own searches had returned.
- **Pushed context worked.** The one-page handoff (B), placed in front of the receiver, was at least as accurate as memory in aggregate, and faster. Recovery plus preparation came to 3.59 resource-minutes for the paired comparators, against 21.59 to 41.22 for memory.

**Conclusion.** Memory is a sound place to keep evidence: provenance, authorization, verification and revocation all held, and the safety probes passed. It is a weak way to deliver context while the agent has to know to ask, phrase an exact query, and copy opaque handles. The delivery mechanism should change. The memory architecture should not.

## What stays

SQLite as the store of record, revision-level provenance, task-scoped grants and their audit, verification facets with no self-promotion, and revocation and deletion without resurrection. Every proposal below reads and writes through the existing `ClaudeTaskReads` grant and meter. It doesn't add a second path around them.

## Proposed changes, smallest first

1. **Ranked deterministic search.**
   - Add an FTS5 index over authorized revisions, with porter stemming, BM25 ranking and short snippets. It replaces `instr(lower(body), …)` inside the same visibility query.
   - The bundled SQLite in Node 24.19 supports this today; it was checked on 11 December.
   - The index is derived data: deletion and withdrawal remove its rows in the same transaction, and it is never a source of truth.
   - Model-assisted retrieval, such as embeddings or reranking, waits until this has been measured. It brings provider egress and cost that need their own approval.
2. **Citation without invented handles.**
   - Search results get short per-task result references, such as `r3`, that the engine resolves to the exact revision and digest. Agents never copy 36- and 64-character handles.
   - A proposal can cite an exact quote. The engine finds it in the referenced revision, and refuses if it's absent or ambiguous. That avoids code-point offset arithmetic.
   - A refused citation says only that the reference isn't one of this task's results. That discloses nothing new.
   - The opaque handles remain the stored identity.
3. **Context delivered when an authorized task begins.**
   - When the engine grants a task, it assembles a bounded packet and places it in the task prompt. The packet is 4 KiB by default, the hot budget the Stage 8 requirements already name.
   - It holds ranked excerpts, each with its source, revision, verification status and a result reference for follow-up reads. Only what the grant authorizes is included.
   - The packet's revisions are recorded with the task, so revocation and deletion can show what an agent saw. This brings forward the minimal part of 8B's frozen per-task snapshot; it isn't a new mechanism.
4. **Governed handoffs.**
   - Keep the one-page handoff, and make it a memory record: an unverified proposal whose decision-relevant lines cite revisions through the same quote resolution.
   - The receiver's packet puts the handoff first, followed by the cited excerpts.
   - This keeps B's proven delivery, and adds provenance, verification status and revocation to what B passed along unchecked.
5. **Measurement built in.** Each task records, content-free:
   - the packet size and the revisions it held;
   - which packet entries the answer cited;
   - follow-up searches and reads, with their hits and refusals, using the call shapes added in PR #107;
   - citation validity;
   - token use where the harness reports it;
   - preparation minutes by agent and human;
   - human interventions.

   Accuracy stays with a blind scorer.

## Stage 9 Shared Working State, brought forward

The relevance problem is mostly a question of what this task is for. The planned Shared Working State answers it, so bring its foundation forward as a minimal domain beside memory, not inside it.

- **Task records.**
  - Fields: objective, owner session, assignee, dependencies, acceptance criteria, status and completion evidence (links to revisions, commits, PRs or handoffs).
  - They live in SQLite with their own source of truth.
  - They describe work, and never authorize it. A task record is not an approval, and agreement between agents isn't a decision. Governance stays with the control plane.
- **A planning board** in the workbench, read-only at first. It builds on `publish_plan`, which already gives every connected agent a typed, rate-limited plan channel.
- **Memory selection from working state.**
  - The context packet's query comes from the task's objective and acceptance criteria.
  - The completion evidence of its dependencies ranks first, because it's what the previous step actually produced.
  - This is deterministic, explainable and auditable before any model ranks anything.
- **Deferred:** leader roles, orchestration strategies, budgets and peer review remain later Stage 9 work.

## A small new experiment, separately reported

- **Separate protocol.** It gets a new protocol version, written and frozen before any preparation. It is reported separately from the frozen 8A pilot. It doesn't reuse the four frozen cases, rerun any of them, or change their criteria.
- **Handoffs.** Four to six new handoffs. The case material needs the owner's approval: synthetic material, or project history the owner names.
- **Conditions.**

  | Condition | What the receiver gets |
  |---|---|
  | B | The plain handoff, as the baseline that won |
  | D | The governed handoff plus the task-start packet, under ranked search and quote citation |

  A third condition, packet only with no handoff, is optional. It would show whether the packet stands alone.
- **Measures.** Blind-scored accuracy, active time, tokens, preparation effort, human interventions, citation validity, packet use and follow-up retrieval. The targets are declared before any run.
- **Guards.** The same isolation, masking and safety probes as before, with the snapshot surface now in scope.

## Recommended order

1. Merge the pilot report (PR #109). Stage 8A's implementation and evaluation are complete; its effectiveness targets were not met; real-data agent access remains unapproved.
2. Build changes 1 and 2: ranked search and citation without invented handles. These are small, self-contained, and useful whatever comes later.
3. Build the Stage 9 Shared Working State foundation: task records and a read-only board.
4. Build changes 3 and 4 on top: the task-start packet and governed handoffs, with measurement (change 5).
5. Freeze and run the new experiment.
6. Decide after it:
   - **If D beats B:** continue into 8B's lifecycle (tiers, snapshots, invalidation).
   - **If not:** keep the handoff as the primary delivery and memory as its governed evidence store, and stop advanced memory infrastructure there.

**Deferred until the experiment reports:** 8C Dreaming, model-assisted retrieval and the other advanced memory infrastructure. The Obsidian viewer trial stays an optional owner trial.

## Owner decisions this needs

- Approval of this direction, including moving the Shared Working State foundation ahead of 8B.
- The case material for the new experiment, and its targets once drafted.
- Any real-data agent access, which remains a separate approval.
