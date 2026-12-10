# Stage 8A · Codex thread binding

**The released Codex adapter remains unqualified for memory.** In the synthetic test, two thread contexts shared a relay and obtained distinct Stage 7 routing identities. Each identity's evidence consisted of the thread ID asserted in MCP metadata. The engine could confirm that the named thread was eligible. It had no independent observation associating the individual call with that thread's live execution. A per-thread proof is still required under the approved Trusted Local Agent profile. [D1 decision](https://github.com/nightwindtilldawn/agent-connector/blob/b600710/docs/adr/0003-trusted-local-agent-profile.md) · [D5 unit](adr/0002-ordinary-knowledge-session-unit.md)

## What the test exercised

The test used the released Codex resolver, relay HTTP client, engine bind and tool handlers, grant store and read-only `whoami` tool. Two synthetic clients submitted their own thread identifiers concurrently through one relay. Both threads shared the same temporary workspace, an in-memory ledger and an injected loaded-thread check. The test configured a disposable connector data directory and Codex profile. It launched no agent, queried no user's project, and issued no memory grant. [Test](../test/messaging.test.ts) · [Resolver](../src/messaging/integrations/codex.ts) · [Per-call checks](../src/messaging/agent-api.ts)

| Condition | Observed result |
| --- | --- |
| Initial concurrent calls and repeat calls | Each thread received its own routing principal with `client-asserted` evidence. The shared relay held two grants. |
| Missing thread metadata | Binding refused. |
| Loaded-thread evidence temporarily unavailable for A | A's call refused; both grants survived. A and B could call again once the check recovered. |
| B closed while bound | B's call refused and its grant was removed. A could still call. |
| In-memory grants cleared, then both threads eligible again | The relay rebound both synthetic threads. Both identities still reported routing evidence. This simulates grant-state loss across an engine restart. Actual Codex process restarts and native tool invocations were outside the test. |

The resolver selects a context from `_meta` and compares it again on use. The engine separately checks current eligibility and access. A message receipt, visibility in the ledger or a thread being open supplies no evidence of which thread originated an MCP call. The fixture records a Stage 7 routing baseline. It does not exercise memory operations or claim an ability to impersonate another caller.

```powershell
node --test --test-name-pattern "Codex qualification" test/messaging.test.ts
```

## Installed interface and next candidate

An offline experimental TypeScript schema export from the installed Windows `codex-cli 0.173.0-alpha.4.1` showed these directions and fields. The export used a disposable profile and required no provider request. The directions matter when assessing what the engine can observe independently of tool arguments. [OpenAI app-server protocol](https://developers.openai.com/codex/app-server)

| Interface | Candidate evidence |
| --- | --- |
| Client to app-server, `mcpServer/tool/call` | The client selects the thread and server. This request contains no independent attestation for the receiving MCP endpoint. |
| App-server to client, experimental `item/tool/call` | `ThreadStartParams.dynamicTools` registers tools. `DynamicToolCallParams` includes thread, turn and call IDs as separate fields from the tool arguments. These are protocol declarations. The released connector does not receive these events for memory. |

The owner chose this adapter on 10 December. Its first qualification is in [Codex app-server adapter](stage-8a-codex-app-server.md). When the owner chose to evaluate it, the plan was: use a Connector-launched app-server on its private stdio pipes, an offline synthetic model and two threads. Bind the principal to the server lifetime and thread the engine created. Exercise actual tool calls, reconnects, same-ID resume, worker modes, source and recipient boundaries and revocation before drawing an admission conclusion. A schema field alone does not establish origin, continuity or exclusive membership. A service on a separate Windows principal is outside this profile's current requirements. Existing Codex sessions and all real project knowledge remain owner-only.
