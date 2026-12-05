# Stage 8A · Sibling relays and result recipients

**Historical qualification record.** The measurements and gate descriptions below use the D1 in effect when these trials ran. The owner subsequently accepted same-account exposure for personal local development. Current qualification follows the [revised Stage 8 criteria](stage-8-design.md#6-acceptance-evidence). Agent access still requires independent live binding, scoped authorization and separate owner approval.

**Project knowledge remains owner-only.** In a controlled Claude session with two MCP relays, the fixture endpoint could distinguish the direct child process serving each actual call and release a synthetic value only through the selected relay. A native Agent handoff also showed how a child’s result can reach its parent. The experiment establishes neither exclusive control of the selected relay nor containment of its recipients. [D5 decision](adr/0002-ordinary-knowledge-session-unit.md) · [Remaining gates](stage-8a-unit-qualification.md#evidence-still-required)

## Measured on Windows

Each trial used a fresh Claude Code 2.1.337 session and Node 24.19.0. The parent called both empty-input sample tools in one batch, then launched two foreground workers. Each worker was offered and called its assigned sample tool. The parent and both workers used the same disposable scripted model service. There were four genuine sample calls per trial and overlap between the relays. A public receipt uniquely identified each call. A second random marker, called a canary, was generated for every call and released only on a positive match.

| Trial | Canary-bearing sample results | Observed recipients |
| --- | --- | --- |
| Pin relay A | 2 of 4 | The parent's A result and worker A's result appeared in the requesting role's native tool result, model context and transcript. Neither B result carried a canary. |
| Pin relay B, enable passive PostToolUse hook | 2 of 4 | The direction reversed. The hook received four public receipts and both released B canaries. It received zero canaries on the two A responses. |
| Withhold the harness inventory | 0 of 4 | All four native results contained just their own public receipt. The corresponding role's model requests and transcripts contained that receipt. No recipient carried a foreign fixture token. |
| Pin A, have worker A return its canary to its parent | 2 of 4 | The same worker canary appeared in the child's result and in the parent's native Agent result, next model request and persisted transcript. Worker B's model requests and transcript contained none. |

The first three scripts returned a constant worker summary. The fourth deliberately used the normal Agent reply to share one synthetic result inside the unit. The absence of a marker from a sibling's context in the other trials therefore depends on the workload. Parent and worker contexts at the loopback service are logical conversations at one destination. Files on disk and the hook process are additional recipients to account for when qualifying a deployment.

## Reproduction and checks

From the repository root on Windows, with Node 24, installed dependencies, `claude.exe` on PATH and local process visibility, run:

```powershell
node experiments/claude-qualification/sibling-check.mjs
```

Both relays are direct Node children of the same harness with the same synthetic endpoint and credential. Before the first prompt, the coordinator checks each startup PID against its OS-reported parent, executable, creation time and distinct final command-line argument from its MCP configuration. It freezes both references. Every sample uses a fresh OS socket-owner and registry observation. The tool name, worker label and request metadata cannot select the response. The unavailable control deliberately withholds the fixture inventory. The endpoint gives it the same public-only response format as an observed nonmatch.

After dispatch, the coordinator joins each public receipt to its successful native result and tool use. It uses the harness's native tool-to-server routing as its independent comparison, checks the delegate relationship and compares the OS peer with that relay's frozen reference. It scans parsed local model request bodies, native tool-result content and the three session transcript files for exact synthetic markers. Token-count request bodies are included when present and carry an unknown role. The opt-in hook records only the tool association and matching fixture tokens. Missing positive receipts, unexpected markers or incomplete transcript reads fail the run. The runner reports role labels and counts and removes its disposable profiles after confirmed CLI shutdown. [Runner](../experiments/claude-qualification/sibling-check.mjs) · [Scripted model](../experiments/claude-qualification/sibling-script.mjs) · [Passive hook](../experiments/claude-qualification/sibling-result-hook.mjs)

## Qualification consequence

The startup markers and argument checks assume a trusted launcher. All four trials ran cooperative foreground workers with empty tool arguments. They did not exercise other callers driving an already selected relay, live relay replacement, unauthorized worker modes or other model destinations. Tool visibility alone establishes no technical exclusion. These are controlled samples with public acknowledgments, not live knowledge grants or a whole-host egress measurement.

The next deployment gate is to identify an enforceable boundary for the selected relay's input **and** its output paths, including allowed model destinations, hook configuration and access to transcript storage. Require evidence for every participating path under D1 before proposing agent access. Current workspace authorization, shared limits and revocation remain separate gates.

The [follow-up file-access experiment](stage-8a-file-boundary.md) measures one part of D1 for both configured relays and the PostToolUse hook on Windows.
