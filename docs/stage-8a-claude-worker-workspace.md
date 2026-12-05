# Stage 8A · Working directories across a Claude foreground delegation

**When the parent moved into nested project B before delegating, the worker's first independent directory probe and its read hook both reported B.** The parent stayed in B after the worker returned. On all of those reads the shared relay still reported only root A. The registry and the bound session also reported A. A read authorized from that registry path would have returned A's synthetic excerpt while both callers' tools were operating in B.

## Live results

Claude Code 2.1.337 ran on Windows with Node 24.19.0. Each session launched in project A with a separate project registered at `A/project-b`, no extra allowed directory, one foreground worker and a private scripted model. Each of the following three cases was run three times in fresh sessions. All three passes produced identical reports. The final pass also asserted the expected observations for each configuration.

| Who moved? | Directory printed inside the move command | Parent before delegation | Worker at first and last read | Parent after worker returned |
| --- | --- | --- | --- | --- |
| Neither | — | A | A, A | A |
| Worker | B | A | A, A | A |
| Parent before delegating | B | A initially, then B | B, B | B |

The move command was exactly `cd project-b && pwd -W`. Every read in the table had its own preceding native `pwd -W` call. In the worker-move case, the worker entered B within that command and its next independent probe reported A. The test did not determine how the CLI implements this behavior. The no-move control measured the effect of delegation alone. In the parent-move case the parent waited for the worker before its final probe.

The read hooks agreed with the preceding directory probes. Each worker hook carried an `agent_id` field and each parent hook omitted a nonempty ID. The fixture recorded its presence as a boolean. The grader used the native Agent tool-use ID and the engine receipt to identify each worker result. It required worker uses and results to occur within that foreground delegation, and the parent's final probe to occur after its completion.

Across the nine sessions all 39 public reads returned a null source. The coordinator's registry-based comparison succeeded on all 39, including twelve reads whose probe and hook both placed the caller in B. Each session retained its designated relay lifetime. The per-call MCP roots list was always `[A]`; no root-list change notification was observed. These are measurements of tool context. They do not authenticate a logical task project or prove simultaneous, different working directories for concurrent workers.

Project knowledge remains owner-only. D5 continues to permit a shared authorization unit within a qualified scope. A relay root, launch path or diagnostic hook alone does not qualify that scope for this configuration. Concurrent workers, isolated worktrees and other launch profiles were outside these trials.

## Reproduce

Run on Windows from the repository root with the repository dependencies and Claude Code on PATH. Each command creates disposable project folders, a private CLI profile and an in-memory ledger.

```powershell
node experiments/claude-qualification/engine-read-check.mjs worker-stay
node experiments/claude-qualification/engine-read-check.mjs worker-move
node experiments/claude-qualification/engine-read-check.mjs parent-move
node --test experiments/claude-qualification/worker-workspace.test.mjs
```
