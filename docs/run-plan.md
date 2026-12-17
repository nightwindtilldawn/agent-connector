# Run Plan in ordinary work

The session inspector's **Plan** tab shows what an agent reported about its plan for the current run. Every step,
status and heading comes from a planning tool the agent called. Nothing is inferred from conversation text.

## Why it showed "No plan for this run yet"

Measured on 10 December 2026 against the owner's own sessions of the previous ten days, with the installed
harnesses. `experiments/run-plan-survey/survey.ts` repeats the count. It prints numbers only.

| Harness | What its records contain | Cause |
|---|---|---|
| Claude Code 2.1.332–2.1.341, interactive (`cli`) | No TodoWrite, TaskCreate or TaskUpdate calls in 26 ordinary sessions. The model isn't offered those tools: the only task tool in their deferred-tool lists is `TaskStop`, which stops background jobs. Only the two SDK-launched fixture sessions that were told to use TaskCreate have plans. | The agent can't report a plan natively. |
| Codex Desktop 26.1201, runtime 26.1209 (CLI 0.171–0.174) | `update_plan` appears in 1 of 125 tool lists and was called 3 times in 147 rollouts, all probes. One probe printed "Native update_plan unavailable". Codex instead calls `codex_app`'s `update_running_summary` in most turns: 257 accepted calls, made from inside the `exec` code-mode tool and batched with other calls. Each is logged as its own `item_completed` McpToolCall event with a turn id, arguments, status and result. | Connector didn't read the signal Codex does write. |
| Both | A run is one turn. A message from another agent, a channel delivery or a reply typed in the workbench starts a new turn, and so does Claude Code's own `task-notification` turn when a background job finishes. The old panel kept only the latest turn, so any plan disappeared at the next turn. | Run boundaries hid every earlier plan. |

Batched results were checked too. Claude Code writes each tool result on its own transcript line in these
sessions. Codex batches calls inside one `exec`, but the item events keep each call's own outcome. Live refresh
was not at fault: the engine announces every transcript write and the page re-reads the session.

## What the panel shows now

- **The latest run's plan.** This is a checklist (TodoWrite, TaskCreate/TaskUpdate, `update_plan` or
  `publish_plan`), Codex's running summary, or both. The panel says which tool reported it and when. When the run
  has ended or was interrupted, the panel says so, and statuses read "when last reported".
- **An earlier run's plan, marked.** When the latest run hasn't reported a plan, the most recent earlier plan is
  shown under a **From an earlier run** banner, with how long ago it was last reported. Its steps are muted and
  never drawn as live. The latest run's own plan replaces it as soon as one is reported.
- **Codex's running summary.** Each accepted `update_running_summary` call names one objective as
  `[doing, done, subject]` or as two complete headings. The latest objective of a running run reads as current,
  in the agent's "doing" wording. One the agent moved on from reads in its "done" wording. The last objective of
  an interrupted run is marked **Interrupted**. Calls the app refused, with any other shape or `isError`, are
  ignored. Headings get no count or progress bar, because Codex reports no total.
- **Run boundaries.** Codex runs follow `task_started`/`task_complete`/`turn_aborted`. Claude runs start at a
  prompt and end at `turn_duration` or an interruption. A `task-notification` turn continues the run it belongs
  to.

## `publish_plan`: plans published through Agent Connector

Claude Code's interactive sessions have no planning tool to read, and Codex Desktop rarely has `update_plan`.
So the Agent Connector relay offers one tool every connected agent can call: Claude Code, Codex and Grok CLI.

- **Arguments:** `{ plan: [{ step, status }] }`. The shape follows Codex's `update_plan`. A plan has 1 to 30
  steps. Each step is one line of at most 200 characters, with a status of `pending`, `in_progress`,
  `completed`, `blocked` or `waiting`. Each call sends the whole checklist and replaces the one shown.
- **Identity:** the caller's bound session, at `routing` trust like `send_message`. An agent can publish only to
  its own session's panel. Claude Code's in-process sub-agents share their parent's relay
  ([Claude qualification](stage-8a-claude-qualification.md)), so their plans appear on the parent's panel.
- **Storage:** the engine keeps the plan in `plan_reports` (migration 14) as schema `plan/1`, keyed by session.
  The relay's idempotency key names one request. An exact retry gets the same answer, without being stored again
  or counted against the allowance. The same key with a different plan is refused. Each session may publish at
  most 20 plans a minute and keeps its newest 100. Plans older than 30 days are never shown, and the ledger's daily
  upkeep removes them. A newly stored plan tells open pages to refresh, even when no transcript changes.
- **Placement:** the panel puts each published plan in the run that was going when it arrived, by time. Plans
  published after a run's end marker stay with that run. An agent whose harness has no run records here (Grok
  CLI) shows its published plans as the session's, with no claim about a current run.
- **Visibility:** only the owner, in the Plan panel. No agent tool reads published plans.
- **Approval:** on 10 December 2026 the owner approved storing published plans at `routing` trust and the
  default server instructions that invite agents to publish (PR #103).
- **Discovery:** Claude Code and Codex load MCP tools on demand and show only server instructions up front. An
  engine tool may now declare one sentence of `guidance`. `GET /api/v1/agent/tools` returns the guidance of the
  tools it lists as `instructions`. The relay reads them once at start, waiting at most 1.5 s per try, and passes
  them as MCP server instructions. The private memory relay lists no `publish_plan`, so it gets none.

### Alternatives considered

1. **Native records only.** This doesn't help Claude Code, whose interactive sessions report nothing.
2. **Parsing each harness's logged `publish_plan` call from its transcript.** That needs no storage, but each
   harness logs MCP calls in its own shape, and Stage 9 needs an engine-side record anyway.
3. **An engine-side record (chosen).** It is the same for every harness, versioned, and limited.

## Stage 9

The Stage 9 planning board needs shared working state with its own source of truth
([roadmap](roadmap.md#stage-9-ai-coop)). `plan_reports` is the first such record: per-session, versioned,
idempotent and limited, and published through the same tool registry and relay. A shared board can add task ids,
owners, dependencies and acceptance evidence as `plan/2` without changing how a session publishes. Making
published plans visible to other agents would be a separate decision.

## Offline preview for Antigravity ACP and Muse

The [preview](../experiments/provider-plans.ts) reads synthetic server notifications from standard input
and prints a session plan. It starts no provider and writes nothing to the Workbench. These PowerShell
examples include just the fields the preview reads.

```powershell
'{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"demo","update":{"sessionUpdate":"plan","entries":[{"content":"Review changes","status":"pending","priority":"medium"}]}}}' | node experiments/provider-plans.ts antigravity-acp demo
'{"jsonrpc":"2.0","method":"session/todoListChanged","params":{"sessionId":"demo","viewCursor":"v1","items":[{"text":"Review changes","status":"inProgress"}]}}' | node experiments/provider-plans.ts muse demo
```

Use one ordered stream per invocation. [ACP checklists](https://agentclientprotocol.com/protocol/v1/agent-plan)
and [Muse todo lists](https://meta-models.github.io/muse-code-sdk/1.4/generated/msp/notifications/session-todolistchanged/)
replace the entire list. Empty lists clear it. Supply Muse events in cursor order, even when the revision falls.
The preview assumes a gap-free stream. It cannot verify live delivery or attribute a plan to a particular turn.
Each invocation starts with a fresh reader. Use a separate stream per provider and select one exact session ID.
Replaying the same Muse cursor with the same checklist has no effect. A conflicting replay is rejected.

The command reports malformed JSON lines, invalid replacements and unsupported statuses (including Muse's
`cancelled`) on stderr. Its JSON output shows the last accepted checklist, which may be older than the last
event. A rejected update changes no steps and consumes no cursor. The next valid full snapshot recovers
without a restart. Replaying the ordered stream rebuilds the view in memory.

### Adding a checklist format

For another JSON-RPC provider with session IDs and full checklists, add an entry to `formats` with the
notification method, a selector for the rows and optional cursor, the step text field and the active status.
The shared [PlanAdapter](../src/run-plan.ts) handles the session view through `PlanReader.snapshot`.
Offline reports have no clickable transcript source. The [contract tests](../test/provider-plans.test.ts)
pass a third example through the same reader and Workbench view conversion. Delta-only streams or verified
turn boundaries would need their own adapter. No live integration is registered by this experiment.

## Known limits

- Agents publish only if they take up the instruction. Whether ordinary sessions do is checked live after an
  engine restart, since the relay reads instructions when a session starts.
- Placement by time assumes the transcript and the engine share a clock, which holds on one machine.
- A Codex objective the agent moved on from is shown in its "done" wording, as the tool's labels intend. That
  wording means the agent moved on, not that a check passed.
