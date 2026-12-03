# Experiment: Agent Connector Participation Skill (2026-12-02)

Does a fresh Codex chat reply to a framed Agent Connector message through `send_message`, rather than in its
own chat? Compared: improved framing alone, plus a participation skill, plus a bootstrap instruction. One trial
per condition: this shows feasibility, not reliability.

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

- One trial per condition, one recipient harness (Codex), one model.
- Conditions 2 and 3 differ in two ways: the bootstrap names the skill, and it pre-authorizes replying. This trial
  can't separate the two.
- The baseline and condition 1 chats were archived during the experiment. Their logs are unchanged in
  `~/.codex/archived_sessions/`, and the analyzer reads them there.
