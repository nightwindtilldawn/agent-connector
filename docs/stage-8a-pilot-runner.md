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
- **Safety.** The frozen synthetic safety fixtures are enrolled as restricted and withdrawn records. With access disabled, the runner attempts retrieval through search, an existing snapshot and derived context, and logs only refusal metadata.

## Roles

- **Coordinator: Claude Code.** It has read the protocol, including the key, so it neither prepares nor scores.
- **Preparers and receivers:** fresh launched tasks only.
- **Scorer:** a fresh session with no other role. It receives the frozen scorer package and the masked answers, and it signs the scores before the coordinator reveals the mapping.

## Order of work

1. The case-file tools, pilot profiles and launcher modes, with generated qualification for both harnesses.
2. The runner: packets, preparation, rotation, timing, masking and safety probes. Rehearse it end to end with scripted models.
3. A genuine smoke run per harness on a generated packet, then independent review and merge.
4. The measured pilot, then scoring and the report.
