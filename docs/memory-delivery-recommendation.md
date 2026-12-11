# Revised memory delivery: roadmap recommendation

**Status: approved by the owner, 11 December 2026.** Claude Code drafted this and Codex reviewed it, as their one consolidated recommendation. The owner's decisions below take precedence over anything else in this document.

## Owner decisions, 11 December 2026

- **Shared Memory.** Shared Memory and its existing architecture stay. The priority is to deliver relevant context automatically once a task is authorized, rather than expecting agents to find every useful record themselves.
- **Shared Working State.** It comes forward, ahead of the advanced memory lifecycle.
  - It starts with minimal task records and a read-only planning board.
  - It then works toward authorized task claiming, progress updates and autonomous coordination.
  - The board must stay useful on its own, and Shared Working State doesn't depend on any memory experiment passing.
- **Handoffs.** They stay temporary in the first experiment. A persistent governed handoff record type waits until it has shown value.
- **Retrieval.** Approved: deterministic retrieval improvements, scoped ranking, reliable citation references and integrated measurement. Deferred: embeddings and model-assisted retrieval.
- **The new experiment.**
  - 4–6 cases with equal 4 KiB context budgets.
  - Realistic tasks involving session restarts, dependency handoffs and important knowledge that isn't already obvious from the repository.
  - Owner-set targets: no loss of accuracy or traceability; about 25% lower median paired total agent effort; no increase in human interventions; and zero tested authorization violations. The case material, the exact scoring protocol and the decision rules still come back to the owner for approval.
  - Failure and inconclusive outcomes are defined before execution.
  - The case material and the finalized scoring protocol go back to the owner for approval.
- **The original pilot results** stay unchanged.
- **Development** continues autonomously, with independent review, under the delegated merge policy.

## Why

The Stage 8A acceptance pilot was implemented and evaluated, and it did not pass its effectiveness targets. The owner accepted that negative result. [Pilot results](stage-8a-pilot-results.md) This document doesn't reinterpret it, and it doesn't claim the pilot identified a cause. It draws on what the pilot recorded:

- **Receivers didn't pull from memory.** Across the four condition C receivers there was one memory search and no reads. The two Codex C receivers made no memory calls. Case 3 is the informative one, because its marks existed; case 1's preparation had failed.
- **Exact-substring search found little.** In the case 1 diagnosis, 24 of 29 searches matched nothing.
- **Agents invented handles.** All seven refused reads used revision handles the preparer had made up, never ones its own searches had returned.
- **Preparation varied by harness.** Codex prepared C in 0.51 minutes (case 2: 6 searches, 3 reads, 10 proposals) and 0.78 minutes (case 4: 17 searches, 41 reads, 10 proposals). Claude took 6.6 minutes for case 3 and failed twice on case 1. Tool counts don't establish token cost or app-server overhead.
- **The handoff did better.** The one-page handoff (B) was at least as accurate in aggregate: it passed four of four cases on the recorded readings, against at most three for C. It was also faster, at 3.59 resource-minutes of recovery and preparation, against 21.59 to 41.22 for C.

The evidence store held: provenance, authorization, verification and revocation worked, and the tested safety probes passed. Those probes cover the tested surfaces only, not anything proposed here. The weak point was how context reached the agent. So the recommendation changes delivery and keeps the architecture.

## What stays

- SQLite as the store of record and the evidence store.
- Revision-level provenance.
- Task-scoped grants with their meter and audit.
- Verification facets, with no self-promotion.
- Revocation and deletion without resurrection.
- The plain source-linked handoff, as the default way to pass work on.
- Every change below reads and writes through the existing grant path, with no second path around it.

Two limits carry over:
- **Revocation.** It can stop further disclosure and invalidate derived records. It can't retract text already delivered to a provider.
- **Real data.** Two existing bounded real-data authorizations remain:
  - the pinned Claude read deployment;
  - the separately pinned Claude observe profile, for the Agent Connector project's shared Task evidence collection. It is read-only unless the owner opts in for each task. [Observation profile](../experiments/claude-qualification/subscription-profile.md#observation-profile)

  Neither covers new packet or handoff delivery, which needs its own approval. Codex real-data access remains unapproved.

## Recommendation, in order

### 1. Prove authorized delivery after admission, per harness

Context must reach the agent only after its grant is live. The two harnesses order this differently:

- **Codex** calls `task.ready` after `thread/start` and before `turn/start`.
- **Claude** receives the owner prompt after bootstrap. It registers its grant only after accepting the fresh owner-turn init.

So adding evidence to Claude's existing prompt would disclose it before admission, and would change its qualified prompt profile. Each harness needs its own proven path.

- **What to build.** A post-admission packet path for each harness, proven on generated data. Where a genuine push after binding isn't available, an automatic first context read is the candidate, and the difference is recorded.
- **Checks at release.** Recheck the live grant and recipient, the current revisions, the selection and the meter immediately before release, with a single idempotent debit.
- **Tests.** Refusal and revocation during assembly.
- **Records.** Kept apart: what was delivered, what was cited, and what was used.

### 2. Bring forward the minimum Shared Working State

- **The schema.** A stable task ID, objective, assignment, acceptance criteria, dependencies and links to completion evidence. It's stored in SQLite as its own source of truth.
- **The board.** A read-only projection in the workbench.
- **Starting data.** Owner-curated fixtures.
- **Limits.**
  - A task record describes work and never authorizes it.
  - A session plan, including one sent through `publish_plan`, is an observation the agent reports. Completing a step can't set verified completion or grant access.
  - Agreement between agents isn't a decision; governance stays with the control plane.
- **Use for memory selection.**
  - The objective and acceptance criteria shape the packet's query.
  - Dependency evidence is re-resolved under the recipient's own scope. It's a candidate for the packet, not guaranteed first place.
- **What it doesn't need.** The packet and measurement stand on this record; a finished board UI isn't a prerequisite.
- **Deferred:** leader roles, orchestration, budgets and peer review remain later Stage 9 work.

### 3. Deterministic retrieval, cheapest first

- **A baseline.** Exact identifiers and paths, plus simple token matching.
- **The candidate.** SQLite FTS5 with BM25 ranking. The bundled SQLite in Node 24.19 supports it; this was checked on 11 December.
- **How to compare.** Measure both by how many eligible sources they recall within the packet's byte budget, on held-out generated queries.
- **Scope-local ranking.** FTS5's BM25 uses statistics from the whole index, and a final visibility filter doesn't make ranking scope-local. [SQLite FTS5](https://www.sqlite.org/fts5.html#the_bm25_function)
  - Test that adding inaccessible data can't change the order or snippets of visible results.
  - Test withdrawal, reindexing, rebuilds and stale references.
  - If those tests fail, score within the scope.
- **Derived data.** The index is never a source of truth. Deletion and withdrawal remove its rows.
- **Deferred:** model-assisted retrieval, such as embeddings or reranking. It brings provider egress and cost that need their own approval.

### 4. Citation without invented handles

- **Short references.** Search results get references such as `r3`, scoped to one authorized run and bound to an immutable revision and digest. Agents don't copy the opaque handles.
- **Quote citations.** A citation can name an exact quote, which the engine locates. A quote establishes where a passage is, not whether a claim follows from it.
- **Withdrawal and deletion.** These suppress or invalidate the handoff lines and packets that depend on the withdrawn material. No stale body is copied into the audit, the board or the logs.
- **Prose handoffs.** A governed prose handoff with several citations would be a new kind of derived write: today's proposal operation accepts one span, not free text. That is a decision for the owner.
- **First experiment.** Use an ephemeral handoff with bounded references instead, and no automatic promotion of anything.

### 5. Measure

Each task records, content-free:
- what was delivered, cited and used, recorded separately;
- the first valid cited answer;
- traceability and support;
- total preparer and receiver resource-minutes;
- actual human interventions;
- input, output and cached tokens for each harness, where the harness reports them;
- inference costs separately from tool and host costs, only where measured.

Failed preparations and missing telemetry are counted explicitly, never as zero. A citation shows the material was used, not that it helped.

## A small new experiment, separately reported

- **The protocol.** A new protocol, frozen before any preparation and reported separately from the 8A pilot. It doesn't reuse or rerun the four frozen cases, and it doesn't change their criteria.
- **The comparison.** Paired: B, the plain handoff, against D, the handoff plus the authorized task-start packet with ranked retrieval and citation references. They run on 4–6 fresh handoffs whose material the owner approves.
- **Equal envelopes.** Both arms get one 4 KiB package of UTF-8 bytes, counting the handoff, excerpts, labels and citations. Both get the same preparation time, task facts and source access, apart from the treatment.
- **Controls.** The order is counterbalanced, the builds are pinned, the scoring is blind, and failed preparations and missing telemetry are counted explicitly.
- **Targets.** Declared beforehand: a useful gain, floors for accuracy and safety, and an inconclusive outcome.
- **Reading the result.** A win supports the next bounded trial only. A bundled result can't show which component helped, so a third arm is added only if attribution is a declared question.
- **Safety probes.** Extended to the new surfaces: the packet, the board, derived handoffs, and the snapshot surface the pilot left untested.

## Recommended order

1. Merge the pilot report (PR #109). Stage 8A's implementation and evaluation are complete; its effectiveness targets were not met.
2. Prove post-admission delivery for each harness, on generated data (step 1).
3. Build the Shared Working State schema and its read-only projection, on owner-curated fixtures (step 2).
4. Run the retrieval baseline, then FTS5 with the scope-local ranking checks (step 3), and add citation references (step 4).
5. Build in the measurement (step 5). Then freeze and run the B vs D experiment.
6. Decide after it reports:
   - **If D shows the declared gain** within the floors: continue into a further bounded trial, and then 8B's lifecycle.
   - **If not:** keep the plain handoff as the primary delivery and SQLite memory as its evidence store, and stop investing in advanced memory infrastructure.

**Deferred until then:** 8C Dreaming, model-assisted retrieval and 8B's tiers. The Obsidian viewer trial stays an optional owner trial.

## Owner decisions still needed

- The new experiment's case material and finalized scoring protocol.
- Any new real-data delivery, and Codex real-data access, each of which remains a separate approval.
