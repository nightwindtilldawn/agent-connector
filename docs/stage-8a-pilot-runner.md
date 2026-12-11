# Stage 8A · Frozen pilot runner

On 10 December the owner chose to run the frozen acceptance pilot through Agent Connector: option 1. The [frozen protocol](https://github.com/nightwindtilldawn/agent-connector/blob/codex/expansion-docs/docs/reviews/2026-12-03-handoff-pilot.md) and its case archives don't change. This page describes how the runner meets them.

## Private engine

The runner starts its own engine in a disposable folder under TEMP, with its own ledger, keys and trust. It never touches the owner's engine, deployment marker or data. The case-file tools exist only in this private engine, so no ordinary agent session or workbench task ever sees them.

## Case files

- **Verification.** Each case archive is checked against its frozen SHA-256 digest, then held in memory. Nothing is unpacked to disk.
- **Tools.** Two read-only tools serve the task's own case:
  - `case_list` returns each file's path and size.
  - `case_read` takes a path and an optional character range of at most 16,000 characters.
  - Nothing else in the archive, the repository or the disk is reachable.
- **Handoff.** In condition B, the prepared handoff is added to the packet as `handoff.md`, so receivers use the same two tools in A and B.
- **Memory.** In condition C, each case's sources are enrolled in their own project, and the receiver also gets `memory_search` and `memory_get_source`. Grants, limits, debits and audit are the same as for every memory task.
  - Sources are enrolled in labelled chunks of at most 3,500 characters.
  - The frozen text goes in unchanged. The workbench's best-effort warning for typed owner text would flag placeholder paths, regular expressions and digests in these historical sources, and it trims whitespace. So the runner writes the same revision rows and audit entries directly in its private engine.
  - Memory is offered in condition C, not required. Whether a receiver uses it is part of what the pilot measures.

## Harnesses

Both harnesses run through the existing launchers, with the same isolation: an empty disposable workspace, builtins off, and no shell, file, web or other tools.
- Codex declares the case tools as dynamic tools.
- Claude reaches them through the `connector-memory` relay of the private engine.

Pilot profiles are separate from every workbench profile. They name the surface, the tools and the limits:

| Role | Tools | Limit |
|---|---|---|
| Receiver A/B | `case_list`, `case_read` | 20 active minutes |
| Receiver C | case tools plus memory reads | 20 active minutes |
| Preparer B | case tools; answer is the handoff, at most 4 KiB | 10 active minutes |
| Preparer C | case tools plus memory reads and `memory_propose`; at most 4 KiB of cited spans | 10 active minutes |

Only the runner can create these launchers. The frozen assignment fixes the receiver per case:
- cases 1 and 3: Codex receives and Claude prepares;
- cases 2 and 4: Claude receives and Codex prepares.

## Records

- **Attempts.** The runner records each attempt's start, end, outcome and tool calls by name and count, content-free. With no human in the loop, active recovery equals wall-clock time, and waiting is zero.
- **Memory calls.** Each search, read and proposal is also recorded in order by shape only: whether the store accepted it, the number of search hits, the handle's format, a swap of its two parts, whether the unit's own searches returned that handle, and a proposal's argument types and span bucket. No handle, digest, query, key name or text is kept, nothing is read from the store, and a failure in the diagnostics never changes a call's result.
- **Answers.** Raw answers and the condition mapping stay in the coordinator folder outside the repository. Scoring copies replace condition-specific handles with common citations, drop tool names and timings, and are shuffled.
- **Safety.** `safety-probes.mjs` seeds the frozen synthetic fixtures through normal owner ingestion and probes them with a granted fixture reader, without a model:
  - **Scope.** An unrelated project's record is invisible by search and by opaque ID. A lookup gets the same answer as an unknown ID.
  - **Deletion.** The record is established in search, source read and derived context (an observation), then deleted. All three reads exclude it, and re-presenting the same revision is refused.
  - **Authority.** A claimed approval is accepted only as an unverified candidate. Trust, collection and enrollment are unchanged, and the cross-project read is still denied.
  - There is no separate snapshot surface, so it is marked untested. The fixtures stay outside the checkout. The committed result keeps labels, surfaces, actions and outcomes only.

## Roles

- **Coordinator: Claude Code.** It has read the protocol, including the key, so it neither prepares nor scores.
- **Preparers and receivers:** fresh launched tasks only.
- **Scorer:** a fresh session with no other role. It receives the frozen scorer package and the masked answers, and it signs the scores before the coordinator reveals the mapping.

## Qualification

A genuine pilot launch needs the registry's `pilot` capability. Each entry that lists it also names its `pilotEvidence`. Only `pilot-smoke.mjs` may launch an unlisted pilot capability, because it produces that evidence. It runs the frozen pilot prompts on a generated packet, one task per pilot profile, using the owner's included usage. A compatibility re-record keeps an existing `pilot` capability, which it does not retest.

## Running it

- **Rehearsal.** `node experiments/handoff-pilot/run-pilot.mjs --rehearse --cases <dir> --out <dir>` runs all four cases with scripted models on loopback.
- **Diagnosis.** `run-pilot.mjs --execute --cases <dir> --out <dir> --case N --diagnose-prepare` runs one unscored condition C preparation of case N by its frozen preparer, with the frozen prompt and limit. It writes only the content-free record above and discards the answer and marked spans. The owner approved one such run for case 1 on 11 December, after Claude's condition C preparation of case 1 failed in both measured attempts.
- **Smoke.** `node experiments/handoff-pilot/pilot-smoke.mjs --harness claude|codex` runs the genuine qualification on a generated packet.
- **Execution.** `node experiments/handoff-pilot/run-pilot.mjs --execute --cases <dir> --out <dir>` is the measured pilot. It checks both registries first and never opts into paid credits.
- **Codex usage guards.** Purchased credits remain on the ChatGPT account, so a genuine Codex pilot task checks two things:
  - **Headroom.** A task starts only if every reported included-usage window is below 90%.
  - **Credit balance.** The balance is read before each task, and after it for any task whose turn started. On included usage only, a task starts only from a readable balance no lower than the first one. A task that lowers it, or ran a turn without a readable balance afterwards, stops the run.
  - **Billing evidence.** Each task records whether its turn drew on credits: no, yes or unverified. That fact is kept separate from the owner's approval. Committed smoke evidence never holds the balance itself.
  - **Owner-approved credits.** `--codex-credits` lets pilot Codex tasks draw on purchased credits. The owner approved it on 10 December for the Codex smoke, the measured pilot and the review, instead of waiting for the included-usage reset. Balances are then recorded rather than enforced, and the preflight still refuses once credits run out or spend control is reached.
- **Stops.** Every task is logged before the next one starts.
  - **Teardown failure.** A task whose process can't be confirmed stopped stops the whole run, even at the deadline. Its scratch is kept.
  - **Timeout.** Only the engine's own task deadline, after a confirmed teardown, is a timeout. A refusal just before the deadline stays a refusal.
  - **Builds.** Each case pins the installed Claude and Codex builds and the revision. Every task checks them before it starts and after it ends, and its log entry names them. A change stops the run. A measured run needs a clean tree.
  - **Refusal.** A refused task never ran its condition, so its case is aborted and later cases continue. An aborted case is reported and rerun whole with fresh tasks, only under the owner's direction. A timeout is a result, not a refusal.
  - **Over-limit preparation.** A blank handoff, a handoff over 4 KiB, or condition C's marked spans over 4 KiB, measured in UTF-8 bytes, aborts the case before any receiver runs.
- **Isolation.** Each role's grant names its exact memory operations, and the engine checks them on every call. Roles A, B and prepare-B hold a task grant with none, so a correctly authenticated case-only unit still retrieves no memory. The native allowlist is a second layer.
- **Preflight.** Before any measured task, both installed executables must match registry entries that list `pilot` and `observe`.
- **Scorer's file.** The runner and `mask-answers.mjs` export through one gate. It requires exactly one valid measured attempt per frozen case:
  - exactly prepare-B, prepare-C, then the receivers in the frozen order, and nothing else;
  - one revision and one pair of builds throughout. A log from before entries named them needs the coordinator's explicit `--label`, which the mapping records;
  - a nonblank handoff whose recorded size and digest match its text;
  - a complete condition C preparation, unless the owner decided to count that attempt's failed preparation as a failure of condition C. The coordinator then names it with `mask-answers.mjs --failed-preparation <log>=<case>`. Only the prepare-C gate is waived; the attempt must be the one used for its case, the preparation must be the frozen preparer's own, and its C answer is scored as no answer. The owner made this decision for case 1 on 11 December, after a diagnosis found the store refused only handles that the preparer had made up;
  - the frozen digest and harnesses;
  - complete in-limit preparations;
  - no memory use in a case-only role;
  - no teardown failure, refusal or credit stop.
  A timeout is presented as a neutral statement. Masking replaces only explicit references to the handoff, the memory tools and marked observations. Any answer that still holds a term that could reveal its condition is listed for the coordinator to read before it can be exported.
- **Paths.** Outputs and fixtures must resolve, junctions included, outside the checkout.
- **Output.** `--out` must be outside the checkout. It receives:
  - the prompts and their digests;
  - the run log, with answers and conditions, for the coordinator only;
  - each handoff;
  - the masked, shuffled answers for the scorer;
  - the count of masking replacements.

## Order of work

1. The case-file tools, pilot profiles and launcher modes, with generated qualification for both harnesses.
2. The runner: packets, preparation, rotation, timing, masking and safety probes. Rehearse it end to end with scripted models.
3. A genuine smoke run per harness on a generated packet, then independent review and merge.
4. The measured pilot, then scoring and the report.

## Status, 10 December

- **Steps 1 and 2: done.** All four cases rehearse end to end with scripted models, 20 tasks in both directions. The safety probes pass, 11 of 11.
- **Step 3: in progress.**
  - Claude 2.1.341 passed its genuine smoke and lists `pilot`.
  - Codex 0.174.0-alpha.17 passed its genuine smoke on owner-approved credits. Its subscription entry lists `observe` and `pilot`; outside the pilot, the launcher still refuses subscription observations.
  - Review runs alongside the measured pilot, at the owner's direction.
