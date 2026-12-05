# Stage 8A · Claude Code adapter qualification

**Historical qualification record.** The measurements and gate descriptions below use the D1 in effect when these trials ran. The owner subsequently accepted same-account exposure for personal local development. Current qualification follows the [revised Stage 8 criteria](stage-8-design.md#6-acceptance-evidence). Agent access still requires independent live binding, scoped authorization and separate owner approval.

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

## Per-operation observation during Claude MCP discovery

On 4 December 2026, the Windows experiment launched two genuine Claude Code 2.1.337 sessions in the same disposable workspace. Each had its own configuration directory. One launched two Node MCP servers and the other launched one. Each server made a fresh loopback request on the MCP initialized notification and another on the tool-list request. The coordinator identified the peer before comparing it with the expected session for that request. No model prompt, workbench account or knowledge grant was involved.

| Question | Observation |
|---|---|
| Can Windows distinguish the two sessions in the same workspace? | Yes in this fixture. Each socket owner traced to exactly one fixture-launched Claude PID. The corresponding Claude-written registry supplied the expected session ID and canonical workspace. All four observed peer lifetimes were direct children of their Claude processes. |
| Can it distinguish two MCP servers under the same session? | Yes. Their harness PID, start time, session ID and workspace agreed. Their socket-owner PIDs differed. Recording the relay PID and its OS creation time distinguished them. |
| Does a new connection from the same peer retain that identity? | Both discovery events arrived on distinct TCP connections in each of four pairs. Fresh observations gave the same session, workspace and exact relay and harness lifetimes within each pair. |
| What happens after restart? | The coordinator stopped the first Claude process and launched a fresh profile with the same explicit session ID in another workspace. Its new creation time and registry workspace broke the previous comparison. Separate in-memory comparisons varied each identity field individually. The live run exercised a new launch, not a persisted conversation resume, OS PID reuse or an in-session workspace move. |
| What does observation cost? | One run on Windows with Node 24.19.0 measured 632–1,161 ms per request across eight observations, including concurrent ones. Each observation queried the socket owner before and after the process and registry reads. This is a feasibility measurement on one host. No additional cost is imposed on released messaging calls. |

Run `node experiments/claude-qualification/discovery-check.mjs` with local Windows process visibility, Node dependencies installed and `claude.exe` on PATH. The launcher uses fresh profile directories, an explicit MCP configuration and an inert loopback model endpoint. Its stdin stays open without sending a prompt. The runner prints timings and counts and removes its temporary tree after confirmed CLI shutdown. If shutdown fails, it reports the retained directory. [Runner](../experiments/claude-qualification/discovery-check.mjs) · [OS observation](../experiments/claude-qualification/observe-peer.mjs)

**Evidence boundary.** The coordinator knew which CLI processes it had launched and where to read their registries. The OS readings are separate snapshots. The registry start value uses the existing subsecond tolerance, while comparisons between observations use exact OS start times. The workspace comes from the harness registry. The measured events were MCP discovery callbacks in a fixture peer. They provide no evidence for distinguishing a top-level model tool call from a subagent using the same relay. Host containment and authority to issue a grant remain open.

## Next qualification decision

The [D5 session-unit experiment](stage-8a-unit-qualification.md) compares actual calls from two concurrent sessions and a fresh launch with a reused session ID. Its results and outstanding gates are recorded separately from the discovery measurements above.

The [shared-relay invocation experiment](stage-8a-invocation-attribution.md) found incomplete worker attribution at request time. Under [D5](adr/0002-ordinary-knowledge-session-unit.md) the next question is whether each call can be bound exclusively to an owner-authorized unit of one session and its qualified in-process workers. Current workspace authorization, D1 containment, shared limits, effective withdrawal and separate owner approval remain gates. Project knowledge remains owner-only. The second-harness handoff and pilot arm C remain pending.
