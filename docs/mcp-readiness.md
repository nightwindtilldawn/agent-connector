# MCP readiness

Agent Connector learns whether a session's Agent Connector tools are loaded from the session's own client
starting up. No agent is prompted, no model runs and no tool is called. What is learned is evidence for people and
for a designated Leader to read. It never allows a call, and no call depends on it.

Code: `src/messaging/readiness.ts` (the evidence and the answers), `src/relay/relay.ts` (the reports),
`src/messaging/agent-api.ts` (the route). Tests: `test/readiness.test.ts`, `test/readiness-view.test.ts`.

## What is observed

Every MCP client starts the relay (`src/relay/relay.ts`) as its Agent Connector server. The relay now tells the
engine how far that client's startup got:

| Phase | When the relay reports it | What it shows |
| --- | --- | --- |
| `started` | The relay process is up and reached the engine | A client launched the relay |
| `initialized` | The client sent MCP `notifications/initialized` | The MCP handshake completed; the client's name and version |
| `listed` | The relay answered the client's `tools/list` | The tool names it gave, and the engine's digest of that list |
| `closed` | The transport closed, or a stdio client's input ended | The client went away |

Each report carries the whole current state, so a lost one is corrected by the next. The relay repeats its report
every 30 seconds (the engine names the interval). A report is one request with a 5 second limit, sent beside the
client's own requests and never ahead of them. The last one, `closed`, has 1.5 seconds. An engine that is down, or
older and without the route, changes nothing for the client.

Reports go to `POST /api/v1/agent/ready` with the agent key. The answer holds only `ok`, the heartbeat interval and
the digest of the current tool list: no grant, no identity, no session.

## Tying a report to a session

A report names a relay, not a session. The engine asks the integration's own identity resolver, the one a bind uses,
whether this relay belongs to one session. It passes the report's connection and environment and no call `_meta`,
because a report has none.

- **One relay per session** (Claude Code): the resolver finds the client process behind the connection and its
  current session, exactly as at bind. The relay is tied to that session at the trust the resolver established.
  Later reports recheck with the resolver's per-call check.
- **One relay for several sessions** (Codex threads): the resolver names a thread only from a call's `_meta`, so it
  refuses a report. The relay stays **unattributed**. It says nothing about any thread. A thread shows evidence
  only once it calls a tool itself, through its own grant.
- **A relay seen serving another context**: if a grant on a relay is keyed to a context other than the one its
  reports have (the resolver's `grantContextKey`), the relay is shared. It is never tied to a session by a report
  again, even after that grant ends.

A resolver may also decline to name a session from a report (one that identifies a session only during an active
turn, for example). Its relay then stays unattributed at startup and while idle. Readiness never relaxes such a
guard.

The value a client puts in the relay's environment to name its session can be private (a launch nonce). It is
handed to the resolver and not kept: the table holds only a digest, to notice that it changed, and no view, tool
answer or log shows it.

When a report and a call name different sessions on the same relay (a client that moved to a new session, as after
`/clear`), the later check stands and the earlier one stops counting.

Identity lookups for reports have their own rate limit, with the same numbers as binding. Reports can't run more
lookups than binding allows, and they can't use up what a real bind needs.

## The six answers

Each is `true`, `false` or `"unknown"`, with a reason when it isn't a plain yes. Missing or stale evidence is
always `"unknown"`. Each answer has its own evidence, and none is derived from another.

| Answer | Yes means | Evidence | When it is no | When it is unknown |
| --- | --- | --- | --- | --- |
| `supported` | The session's agent declares an identity check, a session source and at least one tool | The `AgentIntegration` declaration | The agent declares none, or isn't registered | Never |
| `connected` | A relay tied to this session reported `initialized` or `listed` | A fresh report | The relay started and its client never finished initializing | No relay is tied to the session, or the report is stale |
| `advertised` | That relay answered `tools/list` with the list that is current now | A fresh `listed` report whose digest matches | The client is connected and hasn't listed yet | Not connected, or the list changed since |
| `sessionVerified` | The resolver tied a relay to this session, at startup (`by: "handshake"`) or on a call (`by: "call"`) | A fresh attribution, or a live grant | Never | Neither exists |
| `authorized` | The session's access isn't revoked, it is eligible, and at least one declared tool is open at its trust | The access record, the session source and the declarations, read when asked | Revoked, not eligible, or no tool at its trust | The session source can't answer now |
| `observedWorking` | A tool call from this session completed under a grant that is still live | The grant's last completed call | Never | No such call, or the grant ended |

`authorized` lists the tools the session could call at the trust its current evidence shows. With no current
identity evidence it lists what the lowest trust allows, and says so. It describes the checks a call will meet. It
isn't one of them.

`unattributedRelays` counts connected relays of the same agent that are tied to no session. They may or may not
serve this one.

Process presence, an installed plugin, an open session and a session's being reachable for messages are not
evidence for any answer.

## What makes evidence stale

| Event | Effect |
| --- | --- |
| The client disconnects | The relay reports `closed` and its record is removed. If it can't, the record ends 90 seconds after its last report. |
| A relay stops reporting | Its record is unknown after 90 seconds (three missed heartbeats). |
| The relay restarts | A new relay has a new id and starts from `started`. |
| The engine restarts | Reports and grants are held in memory only. Everything is unknown until relays report again. |
| The user revokes a session | Its attribution is dropped and its grants end. `authorized` is no, read from the record. |
| The user revokes an agent | Its relays' records are removed and its grants end. |
| "Reset agent access" | Every record is cleared along with every grant. |
| The tool list changes | `advertised` is unknown until the client lists again. The relay's next report learns the new digest and sends MCP `notifications/tools/list_changed` once. |
| The client listed while the engine was away | It was given no tools. The relay's first report after the engine returns sends `list_changed` once, so the client asks again. |
| The session ends or is hidden | `authorized` is no at the next read. |
| The client moves to another session | The next report moves the evidence. The old session shows none. |
| A grant goes idle or expires | `observedWorking` and call-based identity end with it. |

A heartbeat renews a report. It never renews or uses a grant.

## Where it shows

- **`list_sessions`.** Each caller sees its own session's readiness in full, under `tools`. A session sees other
  sessions' readiness only when the working state says it could offer a task on this very call: a live Leader
  designation in a project where agents are on, at the trust offering needs (`canOfferNow`,
  `src/working-roles.ts`). It then sees the six answers alone for each session it could already see. Readiness
  never changes which sessions are listed or whether one can receive a message.
- **Workbench.** Settings → Messaging → Agent tools lists every open session with one state and the six answers,
  and names agents whose clients serve several sessions. It reads `GET /api/v1/messaging/readiness`, a Workbench
  route: no agent, hook or relay credential reaches it.

## What it never does

- A report issues no grant. A session with a complete handshake still binds on its first call.
- Nothing in the call path reads readiness. Every call is admitted as before: grant, declared tools, identity
  recheck, access, eligibility and trust.
- A report can't raise trust. The trust shown is the resolver's own.
- A report can't add tools. Only names in the engine's current list are shown, and a list counts only with the
  digest it was read from.
- Task assignment and reviewer selection don't require readiness. Their existing checks decide.

## What it is built from

| Need | Existing part |
| --- | --- |
| MCP lifecycle | The relay's MCP server: `oninitialized`, the `tools/list` handler, `onclose` |
| Transport to the engine | `RelayClient`, its agent key and engine discovery |
| Which session | Each integration's `IdentityResolver`: `resolve`, `stillMatches`, `grantContextKey` |
| Which tools | `AgentIntegration.tools`, `toolAllowed` and the tool list route's own filter (`listedTools`) |
| Authorized | `AgentAccess.check`, `SessionSource.eligibility`, `meetsTrust` |
| Observed working | `Grants`: a live grant's last completed call |
| Who may see peers | Shared Working State designations (`WorkClaims.view`) |
| Discovery | `SessionView` and `list_sessions`; the Workbench messaging routes |

One thing is new: a bounded in-memory table of relay reports (`Readiness`), kept beside `Grants` and swept with
them. It holds at most 512 relays, 128 per agent.

The Provider Capability Registry is not written to. It is a persistent, append-only record of provider facts such
as plans and installations. Readiness is per session, lasts seconds and must be forgotten on restart, so storing it
there would keep evidence past its life. An installation fact in the Registry is likewise not used as evidence that
a session's tools are loaded.

## Adding an agent

An agent whose client starts `src/relay/relay.ts` needs nothing: its resolver decides attribution. An agent with a
relay of its own reports through `RelayClient.ready` or `reportReadiness`. No rule in readiness names an agent.

## Limits

- A report is a claim by a holder of the agent key. Relay ids are random and are not shown to agents, but a holder
  that knew one could report under it. The worst result is a wrong display for a session until its relay's next
  report or its next call: no grant, tool or permission changes.
- A client that is killed without closing its relay's input shows as connected for up to 90 seconds.
- Grok's HTTP relay is stateless and sends no reports. Its sessions show evidence only from calls.
- Threads behind a shared relay are unknown until each calls a tool. That is deliberate: a report can't say which
  thread it is for.
- `connected` and `advertised` describe the relay and the list it gave. They don't show that the model has the
  tools in its context.
