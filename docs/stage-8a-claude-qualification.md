# Stage 8A · Claude Code adapter qualification

**Decision, 4 December 2026.** Keep project knowledge owner-only. The current Claude messaging adapter can corroborate a session at bind time. Admission for agent memory still needs evidence of the caller, process lifetime and project on each operation, plus an independently enforced boundary around the owner's data and credentials. No agent memory operation qualified.

The implementation baseline is [main at 5feb0af](https://github.com/nightwindtilldawn/agent-connector/tree/5feb0af8be4d0b7960b88b86e296ec3361c0458e). The criteria are in [the approved design at bc9e0a4, §§2, 5–7](https://github.com/nightwindtilldawn/agent-connector/blob/bc9e0a475380ecb21f4f514293c1bd21ac6efde9/docs/stage-8-design.md). This assessment follows [the owner workbench milestone](https://github.com/nightwindtilldawn/agent-connector/pull/49).

| Question | Evidence and result |
|---|---|
| Who issues the identity? | The engine issues an in-memory messaging grant. On Windows its strongest Claude resolver combines the OS-reported loopback connection owner and process ancestry with Claude's per-user session registry. The registry supplies the session ID and working directory. The supported evidence level is `corroborated`. A named live session on the environment fallback has `routing` trust. [Resolver](../src/messaging/integrations/claude.ts) |
| How fresh is the calling peer? | The Windows probe below counted one socket-owner query, one process-table query and one registry read at bind. The ordinary recheck on that same socket consulted only the registry. The API separately checks the grant, integration, tool and eligibility. Per-operation transport identity and a non-transferable session channel remain unproven. [Agent API](../src/messaging/agent-api.ts) |
| How fresh are the process and project? | If the registry supplies a process start time, its reader checks process evidence. Parent links use PIDs. The grant anchor stores the Claude PID and the asserted session ID. It omits the observed creation time, and the recheck compares session ID and PID. The registry's working directory is captured at bind. Current project placement, PID reuse and continuity through a reconnect still require qualification. [Registry](../src/live.ts) · [Process tree](../src/messaging/process-tree.ts) |
| When does a grant stop working? | The synthetic HTTP regression below covers an incomplete registry read at either identity or eligibility, successful recovery using the original grant, an ended session with an unrelated file unreadable, and a visible replacement session after a clear. The API also enforces idle and absolute expiry, and engine restart clears in-memory grants. [Grant lifecycle](../src/messaging/grants.ts) |
| Which callers can be distinguished? | Stage 7 separately checks known subordinate session records. Evidence for attributing two callers sharing a single relay, including an in-process subagent, is missing. The earlier two-session messaging observations exercised messaging delivery and subordinate target exclusion. [Stage 7 acceptance](stage-7-acceptance.md) |
| Which threat boundary was tested? | The loopback observation used one cooperative local process. It did not test containment of a shell-capable harness under the engine owner's Windows account. Restrictions across shell, file and process access to privileged endpoints, credentials and storage require separate deployment evidence with synthetic canaries. |
| What can an agent do with project knowledge? | Enrollment and record access use the authenticated workbench audience. Claude declares messaging tools only. The owner enrollment and curation tests exercise the existing boundary. No memory grant, cross-harness handoff or pilot is enabled by this assessment. [Curation tests](../test/knowledge-curation.test.ts) |

## Repeat the observations

Run from the repository root with dependencies installed. The first command requires Windows and visibility of the probe's own loopback connection and process table.

```powershell
node experiments/claude-qualification/check.mjs
node --test --test-name-pattern="partial registry read|Claude Code identity|Claude Code's fallback" test/messaging.test.ts
node --test test/knowledge-enrollment.test.ts test/knowledge-curation.test.ts
```

On Windows with Node 24.19.0 the probe returned `corroborated` and `match: true`. The bind counts were 1/1/1 for connection owner, process table and registry. The recheck counts were 0/0/1. Both ends of the socket belonged to the probe. Its registry was synthetic and named the probe's own process, so the ancestry lookup matched at depth zero. This measures which observations the resolver requests. It exercises neither the Claude executable nor two independent harness sessions. A restricted run could not trace its socket and the resolver refused the bind.

The HTTP regression uses the real agent API and disposable grants with synthetic process and registry inputs. On the baseline, an already-bound `whoami` call returned HTTP 401 when a partial read hid its session. With the fix, uncertain checks return HTTP 503 with a retry interval. The original grant works again after recovery. A confirmed loss of session continuity still returns HTTP 401 and revokes the grant. [Regression](../test/messaging.test.ts)

An unreadable live PID file affects an ancestry check only on that chain, and an existing grant only when the missing row could belong to its PID. A directory-wide read failure still leaves absence indeterminate. An eligibility query that knows only a missing session ID can remain unavailable while any live PID file is unreadable. Stale files for dead PIDs and stray malformed files do not cause this condition. [Registry fixtures](../test/live.test.ts)

## Next qualification decision

Before issuing the first memory grant, demonstrate session-specific caller attribution at each operation across two disposable Claude sessions, a reconnect, restart and workspace change. Record how the deployment distinguishes a shared or subordinate caller and enforces D1 containment for each enrolled harness. Until those observations exist, the second-harness handoff and pilot arm C remain pending.
