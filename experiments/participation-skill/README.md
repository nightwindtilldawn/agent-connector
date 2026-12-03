# Experiment: Agent Connector Participation Skill (2026-12-02)

Does a fresh Codex chat reply to a framed Agent Connector message through `send_message`, rather than in its
own chat? Compared: improved framing alone, plus a participation skill, plus a bootstrap instruction. Conditions 3 and 4 ran twice
each, the others once: this shows feasibility, not reliability.

## Setup (identical across conditions)

- Recipient: a fresh Codex desktop chat in this project, opened by the user, who typed "hi". Codex
  `gpt-6.2-astra`, reasoning effort `medium`, approval `on-request`, sandbox `workspace-write` (observed in each
  chat's `turn_context`). MCP: the same `agent_connector` relay; its namespace has no description.
- Sender: this Claude Code session, through the real relay (`tools/send.ts`).
- Engine: milestone 4 at `19eae45` (reply line before the text) for conditions 1 to 3; `a0e995d`'s older framing
  (reply line after the text) for the baseline.
- Messages: **A** `Reply to this message with the single word: received.` with `require_reply: true`. The user
  allowed the first contact on the card. **B** `FYI, no action needed: this is a test note from the Claude Code
  session.` with `require_reply: false`. The user didn't type in the Codex chat during a trial.
- What varies: condition 2 installs `agent-connector-participation/SKILL.md` project-scoped in
  `.agents/skills/` (Codex's repository skill root). Condition 3 also adds `AGENTS.md` = `bootstrap.md`. Nothing
  global was changed.

## Measures

Observed in the Codex log (`tools/analyze.ts`) and in the engine's journal:
- **skill discovered:** listed among the session's available skills;
- **skill activated:** a tool call opened its `SKILL.md`;
- **tool discovery** and **invocation:** tool calls that look up or call `send_message`;
- **authorization:** the engine recorded and accepted the reply;
- **delivery:** the reply's journal state.

Statements about why Codex acted as it did are inferred from its own words and marked as such.

## Results

| | Baseline (old framing) | 1: framing | 2: framing + skill | 3: framing + skill + bootstrap |
|---|---|---|---|---|
| Skill discovered | — | no (not installed) | **yes** | **yes** |
| Bootstrap in context | — | no | no | **yes** |
| A: skill activated | — | — | **yes** (opened SKILL.md) | **yes** |
| A: tool discovery | no | no | no | **yes** (searched its tools for `agent_connector__send`) |
| A: `send_message` called | no | no | no | **yes**, `reply_to` set correctly |
| A: authorized by engine | — | — | — | **yes** (`m-992bafb4d7e3` accepted) |
| A: delivered to the sender | — | — | — | **yes** (`observed`: it reached the Claude Code session, framed, `re m-d3b9685e4695`) |
| A: what Codex wrote in its chat | "received" | "May I send it 'received'?" | "May I send `received` through Agent Connector?" | "Agent Connector queued the reply `received` for Claude Code." |
| B: unnecessary reply | — | none | none | none |

Files: `results/0-baseline-old-framing.txt`, `results/1-framing-only.txt`, `results/2-framing-plus-skill.txt`,
`results/3-framing-skill-bootstrap.txt`.

### Added after the decisions: the control, the repeats and MCP server instructions

| | 4: framing + standalone bootstrap (no skill) | 4, repeat | 3, repeat | 5: MCP server instructions only |
|---|---|---|---|---|
| Instructions visible at session start | **yes** (`AGENTS.md`, standalone) | **yes** | **yes** (names the skill) | **no**: namespace description empty, text absent |
| Skill discovered / activated | no / no (not installed) | no / no | yes / yes | no / no |
| A: tool discovery | **yes** | **yes** | **yes** | no |
| A: `send_message` called, `reply_to` correct | **yes** | **yes** | **yes** | no |
| A: authorized by engine | **yes** (`m-d6a437d47c4d`) | **yes** (`m-cd764431107c`) | **yes** (`m-b85ba8a1d59f`) | — |
| A: delivered to the sender (`observed`) | **yes** | **yes** | **yes** | — |
| A: Codex's chat | "Agent Connector queued the reply `received`." | same | "Agent Connector queued `received` for Claude Code." | "May I send it 'received'?" |
| B: unnecessary reply | none | none | none | (B not sent) |

Files: `results/4-framing-standalone-bootstrap.txt`, `results/4r-…-repeat.txt`, `results/3r-…-repeat.txt`,
`results/5-mcp-instructions.txt`. Condition 5's relay change is kept as `condition-5-relay-instructions.patch`; it
was reverted after the probe.

**Condition 5 failed to establish instruction visibility at session start** (observed). The Codex desktop app
starts an MCP server lazily, on a chat's first use of its tools; this chat's context was built before any relay
existed. As a single exploratory follow-up, message A was sent anyway. The instructions never appeared in the log
afterwards, Codex made no tool call, and it asked its user first, as in condition 1. That one probe shows no
runtime effect either. It can't show whether runtime instructions would ever help.

**Two separate capabilities** a harness may or may not have; don't assume one implies the other:
- *Startup instruction availability:* text the agent has before it reads the first message (project instruction
  files, server instructions on harnesses that start servers eagerly).
- *Runtime instruction availability:* text that reaches the agent only once a tool or server is loaded
  mid-session (deferred tool discovery, a skill read on demand).
For Codex desktop: project instructions are startup (verified); MCP server instructions are neither (observed in
one probe); skills are runtime (verified: discovered at startup, read on demand). Other harnesses must be checked
on their own; Claude Code, for one, lists MCP server instructions in its system prompt, which this experiment
didn't test.

## Reading (inferred)

- The improved framing changed Codex's understanding. With the old framing it answered in its chat. With the new
  framing it knew the answer belonged to Claude Code, but asked its user before sending. Its own system prompt
  says not to send messages to others "unless explicit authorization is already provided".
- The skill alone was discovered and read, but didn't change that: Codex still asked first.
- The project `AGENTS.md` bootstrap is what let Codex send. It's an instruction from the project, which Codex
  treats as the user's standing authorization. That is a real authority question, not only a discovery one: a
  bootstrap that tells an agent to reply is the user pre-authorizing replies. The engine still decided whether the
  reply was allowed.
- No condition produced an unnecessary reply to B.
- **The control (condition 4) separates the two:** the standalone bootstrap, without the skill, was enough, twice.
  What changed Codex's behaviour is knowing, at startup, that its chat doesn't reach the other agent and that
  replying through `send_message` is expected; the skill wasn't needed for a simple reply (conditions 3 and 4 both
  2/2).
- **Current Codex mechanism:** the project bootstrap (verified), installed only with the user's explicit approval.
  MCP server instructions and the skill stay optional mechanisms for other and future harnesses.

## Decisions (user, 2026-12-02)

- **Results accepted.**
- **Standing reply authorization is to be supported,** explicitly approved by the user and narrowly scoped. It
  lets an agent answer an authorized inter-agent message without asking its user each time. It grants no
  unrestricted outbound messaging, no cross-project access, no shell or file changes, and no authority over
  another agent. First-contact approval, project authorization, exchange limits, native harness permissions and
  revocation all stay. A bootstrap instruction only *communicates* authorization the user has given; it never
  creates it. The engine stays authoritative. Nothing is written into global or project instructions without the
  user's approval.
- **Next:**
  - **Condition 4** (control): improved framing plus a standalone bootstrap (`bootstrap-standalone.md`: the
    condition 3 text without the sentence naming the skill), and no skill. It separates authorization awareness
    from skill activation. Conditions 1 to 3 stay unchanged.
  - **Repeat** the successful conditions in fresh sessions before claiming reliability.
  - **Compare** the smallest supported mechanism per harness for communicating the user's standing authorization:
    project instructions, MCP server instructions, native plugin mechanisms. Don't assume they behave the same.

Note: the experiment's bootstrap text is phrased as an instruction ("to reply, find and call …"). The permanent
wording must state an authorization the user actually gave, and appear only when the user has given it.

## Caveats

- Two trials for conditions 3 and 4, one for the others; one recipient harness (Codex), one model.
- Conditions 2 and 3 differ in two ways: the bootstrap names the skill, and it pre-authorizes replying. This trial
  can't separate the two.
- The baseline and condition 1 chats were archived during the experiment. Their logs are unchanged in
  `~/.codex/archived_sessions/`, and the analyzer reads them there.
