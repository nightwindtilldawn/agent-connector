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
- **Smoke.** `node experiments/handoff-pilot/pilot-smoke.mjs --harness claude|codex` runs the genuine qualification on a generated packet.
- **Execution.** `node experiments/handoff-pilot/run-pilot.mjs --execute --cases <dir> --out <dir>` is the measured pilot. It checks both registries first and never opts into paid credits.
- **Codex usage guards.** Purchased credits remain on the ChatGPT account, so a genuine Codex pilot task checks two things:
  - **Headroom.** A task starts only if every reported included-usage window is below 90%.
  - **Credit balance.** The balance is read before and after each task. If it is lower than the first reading, or unreadable once a task ran, the runner logs that task and stops.
  - The committed smoke evidence records only whether the balance changed, never the balance.
  - **Owner-approved credits.** `--codex-credits` lets pilot Codex tasks draw on purchased credits. The owner approved it on 10 December for the Codex smoke, the measured pilot and the review, instead of waiting for the included-usage reset. Balances are then recorded rather than enforced, and the preflight still refuses once credits run out or spend control is reached.
- **Refusals.** A refused task never ran its condition, so the runner logs it and aborts that case. An aborted case is reported and rerun whole with fresh tasks. A timeout is a result, not a refusal.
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
