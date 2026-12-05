# Stage 8A · Who called the shared relay?

**Decision. The tested configuration is unqualified for agent access to project knowledge.** Windows identified the process handling every sample. A top-level caller and two foreground subagents shared that relay. At request time, the available evidence identified the logical caller on 15 of 42 samples across the two test configurations. Even the successful matches depended on files in a coordinator-controlled test profile. Project knowledge remains owner-only.

## Six trials on Windows

Each fresh Claude Code 2.1.337 session made five top-level calls and one call from each of two native foreground subagents. The experiment used Node 24.19.0 and the relay from main at `63a74ae`. Each row below represents three independent launches.

| Passive fixture hook | Logical caller available at request, by trial | Top-level identified | Subordinate identified | Identified after CLI exit |
| --- | --- | --- | --- | --- |
| Enabled | 5/7, 5/7, 5/7 | 9/15 | 6/6 | 21/21 |
| Omitted | 0/7, 0/7, 0/7 | 0/15 | 0/6 | 21/21 |

In every launch, seven successful calls shared one observed relay process and one relay ID. Three TCP connections carried the sample calls, and at least one carried both a top-level and a subordinate call. Three sample handlers overlapped at peak, including time spent observing the OS. These counts describe the instrumented workload on one host. Transport reuse, call order and concurrent activity do not uniquely identify a caller.

The relay received two MCP metadata keys, `claudecode/toolUseId` and `progressToken`. All 42 tool-use IDs matched the independently graded native results. The tool-use ID originates in the model-provider exchange. It permits correlation in this fixture and carries no authenticated caller or workspace claim.

With the hook enabled, three top-level calls per trial had positive main-transcript placement at receipt. Two parallel top-level calls still lacked it. A hook receipt with no agent ID occurred for top-level calls and was insufficient by itself. The two subordinate calls had positive evidence of distinct agent IDs. The 15 available placements agreed with the native results. Without the hook, transcript evidence for all seven calls became usable only in the later snapshot in each trial. The experiment sampled request receipt and completion, so the exact time between them when a record became visible is unknown.

## What was observed

In separate review runs, Claude Code observed 6/7 placements with the hook and an independent Codex reviewer observed 5/7. Both observed 0/7 without it. In the 6/7 trial, one additional parallel top-level call had reached the transcript. Starting the hook process may give the CLI time to flush its transcript. These measurements establish no ordering guarantee between transcript writes and tool dispatch.

1. **Process.** A real CLI connects to the released stdio MCP relay. A disposable loopback engine observes the socket owner on each accepted sample, the relay and Claude process creation times, their ancestry and the fresh session registry. The harness PID agreed with the launch on every call. The registry workspace describes the launch. These observations do not establish continuing workspace authorization. [OS observation](../experiments/claude-qualification/observe-peer.mjs) · [Endpoint](../experiments/claude-qualification/invocation-engine.mjs)
2. **Logical caller at request time.** Immediately after reading the HTTP body, before looking up the OS peer or returning a result, the engine snapshots exact tool uses in the private session transcripts and optional passive PreToolUse receipts. It compares the request ID to typed, session-scoped records. A positive main-transcript record, child-transcript record or positive child hook ID can supply diagnostic placement. Missing, ambiguous, conflicting or incomplete evidence yields unavailable. Files are read sequentially under the same OS user. Their availability and integrity are unsuitable as a production authorization boundary. [Evidence reader](../experiments/claude-qualification/invocation-evidence.mjs)
3. **Independent grading.** The synthetic tool takes no arguments. On each accepted request the endpoint generates a fresh opaque result. After exit, the coordinator matches that result to the native SDK tool result and its matching tool use, then reads its native parent association. The grader identifies the call without using request metadata, scripted call order or a model-provided role. Only the coordinator sees the stream and the two native delegate calls. The endpoint never receives that ground truth. [Grader](../experiments/claude-qualification/invocation-grader.mjs) · [Runner](../experiments/claude-qualification/invocation-check.mjs)
4. **Authority.** The fixture uses one disposable engine key and a synthetic bind marker. There is no project store or production grant. Neither a process match, a transcript match nor an SDK parent association demonstrates authority over a project. The experiment does not qualify background or nested agents, resume, workspace changes, same-user isolation or deployment containment.

## Reproduction

Use Windows with local process visibility, Node 24, installed repository dependencies and `claude.exe` on PATH. The fixture imports the relay directly from source. Run each invocation mode in a fresh process three times to reproduce the comparison. Counts and timing may vary. The focused unit tests exercise ambiguous evidence and independent grading.

```powershell
node --test experiments/claude-qualification/invocation-evidence.test.mjs
node experiments/claude-qualification/invocation-check.mjs
node experiments/claude-qualification/invocation-check.mjs --without-fixture-hook
```

The runner supplies a fresh home, temporary workspace, CLI configuration, explicit MCP configuration and a scripted loopback Messages endpoint. The real CLI invokes the native Agent tool and the same empty-input sample tool for all callers. No external inference account is used. Runner output counts incoming model requests by category, including rejected requests and unexpected paths, and reports aggregate transport data and per-sample diagnostic evidence. These counters cover the loopback model only. The CLI is configured to suppress nonessential traffic. The experiment includes no host-wide network capture. Temporary profiles are removed after confirmed CLI shutdown.

## Decision at the time of the experiment

Before designing an agent knowledge grant, decide whether to pursue a protected source of per-invocation identity that positively identifies both top-level and subordinate callers and binds that identity to the request. Such a design would also need to establish freshness across reuse and reconnect, verify authority over the current workspace, and qualify D1 containment on the intended deployment. The [discovery qualification](stage-8a-claude-qualification.md) records related process and registry limits. This experiment introduces no production identity or access mechanism.

The owner subsequently approved [D5](adr/0002-ordinary-knowledge-session-unit.md). Ordinary memory now requires proof of exclusive unit membership on each call. These six trials remain negative evidence for reliable per-worker attribution and do not establish exclusive membership. Agent access remains unqualified.
