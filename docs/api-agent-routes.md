# API-funded agent routes

Status: **proposal, revision 1** (2026-12-19). Nothing here is approved or built. It authorizes no paid turn, no
credential, no account change and no deployment. The owner decisions it needs are in [§9](#9-owner-decisions).

The Team Mode recommendation of 19 December keeps every hosted API execution route blocked until "a separately
approved billing policy decision". This document is the input to that decision: what an API route is, how one would
fit the existing engine, what the workbench would show, and what has to be proven before a paid turn.

External facts were read from the providers' documentation on 2026-12-19 ([§12](#12-sources)). Documented support
is not verified behaviour; [§11](#11-not-verified) lists what nobody has run.

## 1. Summary

- An **API route** is an agent session that Agent Connector starts and owns, billed to a provider's API account
  instead of a subscription plan.
- The first candidate is the **Claude Agent SDK**: the Claude Code harness as a library, run locally in a process
  the engine operates. It fits the launcher and integration interfaces that Managed Grok already uses.
- The engineering is modest. The blocker is billing proof: no API route offers a provider-guaranteed maximum per
  task, so none can pass Strict Budget as its rule stands. Monitored Budget is the candidate mode
  ([§5](#5-billing)).
- A **local metering gateway** between the agent and the provider would give the engine per-request usage, a gate
  before each request, and keep the API key out of the agent's process. It is recommended before any paid turn.
- OpenAI's hosted Agents API is not recommended now ([§8](#8-openai)). Raw model APIs and a custom harness have no
  current use ([§7](#7-out-of-scope)).

## 2. The three surfaces

| Surface | Who runs the agent loop | Where tools run | Fit |
|---|---|---|---|
| Agent SDK (Claude Agent SDK, Codex SDK) | The vendor's harness, as a local process the engine starts | This computer | An owned session, like Managed Grok |
| Hosted agent API (OpenAI Agents API, Claude Managed Agents) | The vendor's servers | Vendor sandbox, or a local executor that connects outward | A new trust and approval model |
| Raw model API (Messages, Responses) | Agent Connector would have to | Agent Connector would have to | Replaces a harness; contrary to [architecture §1](architecture.md#1-what-agent-connector-is) |

What the documentation says about the Claude Agent SDK:

- It "gives you the same tools, agent loop, and context management that power Claude Code". The package
  `@anthropic-ai/claude-agent-sdk` runs a Claude Code binary it bundles as an optional dependency; the SDK version
  tracks the bundled Claude Code version. `pathToClaudeCodeExecutable` points it at another binary.
- **Authentication is by API key** (or a cloud provider). "Unless previously approved, Anthropic does not allow
  third party developers to offer claude.ai login or rate limits for their products, including agents built on the
  Claude Agent SDK."
- **Included API credits** exist on Max ($100 a month), Ultra ($200) and Team plans. Free, Pro and Enterprise have
  none. They cover the Claude API, Managed Agents and the Agent SDK, and do not cover Claude Code. They do not roll
  over. With no other credits, "API requests stop until your next monthly API credits arrive. Usage is never
  charged to your Claude plan."
- **Cost figures are estimates.** `total_cost_usd` and `maxBudgetUsd` are computed locally from a bundled price
  table: "client-side estimates, not authoritative billing data". The estimate "can pass this value, so leave
  headroom". The billing fixture in [billing-qualification.md](billing-qualification.md) saw $0.03015 against a
  $0.01 threshold.
- **Approvals.** A `canUseTool` callback receives each tool call that no hook, rule or mode has already decided,
  and "can stay pending indefinitely". Clarifying questions arrive through the same callback.
- **Branding.** A product may say "Claude Agent" or "Powered by Claude". It may not say "Claude Code".

## 3. What already exists

| Piece | Where | Use for an API route |
|---|---|---|
| Owned sessions with owner-set limits | `src/session-launcher.ts`, `src/session-limits.ts` | The launcher, its Settings card and the four limits |
| A connector-owned agent with approval cards | `src/grok-managed.ts`, `src/messaging/integrations/grok-acp.ts` | The precedent for process ownership, cards and close |
| A dedicated Claude process with an isolated environment | `src/knowledge/claude-task-launcher.ts`, `claude-read-launch.ts` | Isolated profile, no user settings, a key passed to one child, `apiKeySource` checked at start |
| Capability registry | `src/messaging/integration.ts` | `sessions`, `delivery`, `replies`, `workbench`, `interrupt`, `billing` |
| Billing modes, reservations and meters | `src/billing.ts`, `src/billing-meter.ts` | `Meter.read` and `Meter.cancel`; the `api` paid source is already named |
| A loopback model endpoint for real clients | `experiments/billing-qualification/loopback.mjs` | Qualification without spending |

Billing rules are keyed by `billing.provider ?? id`. A new integration that declares no shared provider gets its
own row in Usage & Billing, separate from subscription Claude Code.

## 4. Proposed design

One new integration, working name `claude-agent`, shown as **Claude Agent**. One launcher, one session at a time,
opened by the owner from the desktop app. Off by default.

### 4.1 Process and credential

- The engine starts the harness through the SDK with a dedicated configuration directory, no user or project
  setting sources, a strict MCP configuration, and a fixed environment. The owner's subscription profile is never
  read or written.
- User settings must stay unloaded for a second reason: allow rules are evaluated before `canUseTool`, so a rule
  in the owner's own settings would skip the approval card.
- The API key is stored by the desktop owner in the engine's data folder and is never placed in the engine's own
  environment. A key inherited by an unrelated Claude Code session is how a subscription session ran on API
  billing on 28 November.
- At start the engine checks the harness's own report of its credential source and refuses the session on any
  mismatch, as the task launcher does today.

### 4.2 Capabilities

| Capability | From the SDK |
|---|---|
| `delivery`, `replies` | Streaming input: one user message per prompt |
| `interrupt` | `interrupt()` on the open query; closing the process as the fallback |
| Approval cards | `canUseTool`, answered from the existing request cards; the launcher's approval wait applies |
| Questions | The same callback with the question tool |
| `workbench.conversation` | The message stream |
| Limits | `maxTurns` for model turns; the engine's own clocks for working time and window |
| Agent Connector tools | The SDK's `mcpServers` option; in-process or the existing relay is a spike question |

Identity follows the Managed Grok precedent: it rests on the pipes the engine owns, not on a relay binding. The
trust level this earns needs the same review that integration had.

### 4.3 The metering gateway

The harness is given a loopback address as its model endpoint and a per-session token. A small engine-owned
gateway holds the real key, forwards each request to the provider and reads the usage the provider reports in each
response.

| | Stream estimates only | Metering gateway |
|---|---|---|
| Where the key lives | In the agent's own environment; an agent with a shell can read and reuse it | In the engine; the agent holds a token that works only on loopback |
| What is counted | The client's estimate, after the fact | Provider-reported tokens for every request, including subagents and helper requests |
| Stop | Ask the client to stop | Refuse the next request; nothing more is sent |
| Bound on overshoot | None stated by the provider | One request: its input size and `max_tokens` are known before it is forwarded |

The gateway would also refuse request features whose price it cannot compute (server tools with per-request fees,
fast mode, an unknown model). It is not OS isolation: a same-account process can still read the stored key
([architecture §6](architecture.md#6-security-and-trust-model)).

## 5. Billing

**Strict Budget does not fit.** Its rule requires a provider-guaranteed maximum covering the whole operation,
"never a plan window or balance". A workspace spend limit and a prepaid balance are exactly a window and a
balance.

**Monitored Budget is the candidate.** What it requires, and what an owned API session can supply:

| Requirement | Supply | Gap |
|---|---|---|
| Owner risk acceptance, selected source | The existing Usage & Billing flow, source `api` | None |
| Funded reservation | `taskCents` against `monthlyCents`, as today | None |
| Operation identity | The engine owns the session; one prompt is one task id | None |
| Recent cumulative estimates | Gateway counts per request | A reading must be under 10 seconds old. During a long tool run nothing is spent and nothing arrives. The meter contract needs a rule for "no request in flight". |
| Targeted cancellation | Refuse at the gateway, then interrupt and close | A request already forwarded completes |
| Final charge for the task id | None. The provider reports cost by workspace, key and model, not by request, and late | `Reading.kind: "actual"` means a definitive charge. The billing owner must decide what settles a task. |

A proposed settlement rule, for the billing owner to accept, change or reject: settle a task at the gateway's
count priced from a versioned table, and reconcile the month's total against the Console's cost for a workspace
used by nothing else. A difference beyond a stated tolerance pauses new admissions.

**Provider-side backstops**, outside the engine and set by the owner in the Console:

- a dedicated workspace with its own spend limit (requests then fail with "You have reached your specified
  workspace API usage limits");
- auto-reload off, so an exhausted balance stops requests.

Neither is engine proof. Both hold even against a faulty meter.

**A lesson already paid for.** On 19 December an evaluation spent about $40 of Codex credit in nine minutes while
a once-a-minute balance check watched. Balance polling is not a control. Metering has to sit in the request path.

## 6. Workbench changes

| Area | Change |
|---|---|
| Settings → Agents | A second launcher card. The limits editor gains a budget per prompt, so `session-limits/1` needs a new version. |
| Credential | A desktop-only place to store and remove the API key. Paired browsers see only whether one is set. |
| Usage & Billing | A Claude Agent row. Its charged, reserved and pending figures would be the first real ones; no adapter fills them today. |
| Sidebar, logo, charts | A registry entry for the new integration. A funding badge ("API") rather than a new colour, since the provider is the same. |
| Conversation | The composer is always usable and Stop acts on this session's own turn, because the engine owns the process. A per-prompt cost line, labelled as counted by Agent Connector. |
| Approvals | The existing cards and waiting strip. |
| Limits ring | API usage has no five-hour or weekly window. Show month-to-date spend against the monthly budget. |
| Statistics | Tokens as today. Cost is new and applies to API sessions only; subscription tokens are never converted to dollars. |
| New session | One more option, disabled with the billing reason when the route is blocked. |

All of it composes the shared components in `web/src/ui/` ([ui-components.md](ui-components.md)).

## 7. Out of scope

- **Automatic starts.** An owned session could be started by the engine for an incoming message or a task. That is
  the automatic dispatch left for later on 12 December. The owner opens every session.
- **Team Mode roles on API routes.** Decision 6 of the Team Mode recommendation stands until the owner changes it.
- **Raw model API reviewers.** The Verifier experiment found the cheap reviewer did not pay for itself.
- **A custom harness.** Agent Connector governs harnesses; it does not replace them.
- **Shared Memory access, R1, real-data access.** Unchanged and independent.

## 8. OpenAI

- **Agents API (hosted Codex harness).** The harness runs on OpenAI's servers; a local executor
  (`codex exec-server`, installed from an alpha tag) connects outward by WebSocket. Its review setting is
  `auto_review` or `none`, and `none` "does not send those actions to your application for manual approval", so the
  owner would have no approval cards. The pages read state no turn limit, budget, cancellation or Windows support.
  Not recommended now.
- **Codex SDK (local threads).** The closer match to the Claude Agent SDK. Agent Connector already drives a local
  Codex app-server. Whether it can run on API-key billing, and what that route can prove, is a separate
  qualification.

## 9. Owner decisions

| # | Decision | Recommended |
|---|---|---|
| 1 | Reopen API routes for one owner-opened Claude Agent session, outside Team Mode | Yes, after the qualification in §10 |
| 2 | Mode that may admit it | Monitored Budget only, with the provider backstops of §5 |
| 3 | Require the metering gateway before any paid turn | Yes |
| 4 | Record the Console organization as a new model destination under [ADR 0003](adr/0003-trusted-local-agent-profile.md) | Yes; it is a different recipient from the subscription |
| 5 | Add the SDK as a dependency, or drive the pinned client directly as the task launcher does | Decide after the spike |
| 6 | Funding: included plan credits or purchased credits | The owner's; Pro includes none |
| 7 | Who implements and who reviews | Billing changes belong to the billing owner; the author is not the reviewer |

Decisions 2 and 3 change billing policy and need the owner's explicit approval. Enabling a real key is a release
of real-data access to a new destination and needs its own.

## 10. Qualification before any paid turn

Offline, against the loopback endpoint, with a synthetic key and a disposable profile:

1. The harness starts from the pinned, qualified build and reports the expected credential source.
2. Every model request goes through the gateway; none reaches another address.
3. A tool call with no matching rule produces a card; allow, deny and timeout each do what the card says.
4. The gateway's count matches the scripted usage, subagent requests included.
5. A refused request stops the prompt and leaves the session closable; interrupt and close are confirmed.
6. The meter passes the engine's existing synthetic tests for reservation, lost telemetry, failed cancellation,
   restart and reconciliation.
7. The session leaves nothing in the owner's subscription profile.

Then, with separate owner approval and a small prepaid balance: one supervised paid prompt, and a comparison of
the gateway's count with the Console's cost for the dedicated workspace.

Milestones, each its own pull request behind the off-by-default setting: (1) gateway and meter, offline;
(2) launcher, integration and approvals, offline; (3) workbench changes; (4) the supervised paid prompt and its
record.

## 11. Not verified

- Whether the SDK can drive the pinned build through `pathToClaudeCodeExecutable`, or only its bundled one.
- Whether a binary bundled under `node_modules` in this folder starts correctly. The folder carries a
  low-integrity label and executables created in it start at low integrity.
- Whether the client sends every billable request to the configured endpoint.
- How quickly a workspace spend limit is enforced, and whether spend can pass it.
- Whether a prepaid balance can be read by API.
- How subagent tool calls reach `canUseTool`.
- Codex SDK authentication for API billing.

## 12. Relation to the Provider Capability Registry

The owner approved the registry's first phases on 19 December 2026
([pull request 203](https://github.com/nightwindtilldawn/agent-connector/pull/203)). This proposal is written to
fit it and needs nothing from it to be decided:

- The route proposed here would be a registry route. Its launcher would require three verification dimensions
  confirmed for the exact account and harness version: account entitlement, harness compatibility and Connector
  qualification. The qualification in section 10 is what would record the last two.
- Plan facts quoted here (which plans include API credits, that credits do not roll over) are registry
  reference data read from provider documentation. They say what a plan includes, never that this account has it.
- Credit balances and spend stay with the billing engine and the balance book. The registry does not hold them.
- The registry authorizes nothing. Every owner decision in section 9 stays where this document puts it.
- A turn on this route would keep a registry reference, so what the registry said when the turn ran can be
  read later.

## 13. Sources

Read 2026-12-19.

- [Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview),
  [quickstart](https://code.claude.com/docs/en/agent-sdk/quickstart),
  [TypeScript reference](https://code.claude.com/docs/en/agent-sdk/typescript),
  [cost tracking](https://code.claude.com/docs/en/agent-sdk/cost-tracking),
  [permissions](https://code.claude.com/docs/en/agent-sdk/permissions)
- [API credits for Max, Ultra, and Team plans](https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers),
  [workspaces](https://platform.claude.com/docs/en/manage-claude/workspaces),
  [rate limits and spend limits](https://platform.claude.com/docs/en/api/rate-limits),
  [Manage costs](https://code.claude.com/docs/en/costs)
- OpenAI Agents API: [architecture](https://developers.openai.com/api/docs/guides/agents-api/architecture),
  [self-hosted environments](https://developers.openai.com/api/docs/guides/agents-api/environments/self-hosted),
  [approvals](https://developers.openai.com/api/docs/guides/agents-api/sessions/approvals);
  [Codex SDK](https://learn.chatgpt.com/docs/codex-sdk)
