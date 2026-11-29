# Changes since v1

**v1** is commit [`3347e7b`](https://github.com/nightwindtilldawn/agent-connector/commit/3347e7be93df841245bef0780e0689c5023a126a)
("Add Codex permission hook support", 2026-11-29), the first version on GitHub. This file lists the main
differences in the version that follows it. v1 was committed from a working copy partway through a change,
so a few pieces that were written before it but not committed with it (DeepSeek's approvals, their tests)
arrive here too.

## Approvals: Claude Code, Codex and DeepSeek Harness, all tested end to end

- **DeepSeek Harness approvals and questions.** The Harness plugin now races the Harness's own prompt: each
  approval or question it waits on appears as a card in Agent Connector, and whichever side answers first
  wins; the other side's prompt closes (`deepseek-plugin/`, `src/deepseek-asks.ts`). Reinstall the plugin
  with `npm run dsh-plugin:install` to get it.
- **Codex: the hook is checked, not assumed.** Codex silently skips a hook the user hasn't trusted. Agent
  Connector now asks Codex's own app server (`hooks/list`) whether its hook is trusted, and Settings and the
  top bar say so when it isn't, with how to fix it (`src/agents/codex-hook-review.ts`). The `codex` program
  is found on PATH or inside the Codex app from the Microsoft Store.
- **Codex: cards no longer vanish while still waiting.** v1 guessed from Codex's session log that a request
  had been answered in Codex; a script that yields after 30 seconds made that guess wrong, and the card
  disappeared while Codex still waited. That guess is gone: a Codex card stays until it's answered here, or
  Codex ends the hook because it was answered there.
- **Claude Code: "answered in the terminal" fixed.** v1 could take an earlier, already-finished identical call
  (the same file written and deleted moments before) as the answer to a new request and drop its card. Only
  a result written after the request now counts.
- **Settings** has a Codex approvals switch (with the "trust it in Codex" note) and a DeepSeek section; v1
  had only Claude Code's switch.

## Replies: Codex takes messages too

- **Codex replies** go through Codex's own message queue (`thread/queue/add` on its app server, declared as
  an experimental-API client), the queue the Codex app fills when you type while it works. If no app has the
  conversation open, the Codex app is asked to wake it. The reply status follows it to "Delivered"
  (`src/agents/codex-send.ts`).
- **Codex's approval reviewer threads are hidden.** Codex starts "guardian" threads of its own to judge risky
  actions; v1 listed them as conversations, and a message sent to one sat in a queue that never runs. They're
  recognised from their header, hidden (their tokens still count), and refuse messages.
- **Open in Codex ↗** jumps to the conversation in the Codex app (`codex://threads/<id>`), alongside v1's
  links for Grok Bot and DeepSeek Harness.

## The conversation panel, redesigned

The middle column is a modern chat transcript instead of a list of log rows (`web/src/ConversationPane.tsx`,
`Transcript.tsx`, `toolView.ts`, `diffs.ts`, `markdown.tsx`, `viewPrefs.ts`). The sidebars, top bar and
right panel are unchanged.

- **Messages:** your words in a soft block on the right; the agent's as Markdown (headings, lists, code
  blocks with Copy, inline code, bold, http(s) links) across a centred 820px column.
- **Tool calls in groups:** runs of calls between the agent's words become one line, such as "Ran 2 commands,
  edited 1 file" or "Browser verification · 3 actions", folded once done and open while the agent works.
  Each call is a 28px row whose output is merged into it; opening it shows the input (as a diff for edits),
  the output, the raw tool name and the time. Failed steps stay visible with an error mark.
- **One way to name tools for every agent** (`toolView.ts`): "Ran `npm test`", "Read `App.tsx`", "Edited
  `ReplyBox.tsx`", "Searched for `ReplyBox`", "Navigate to page", "Execute JavaScript". Codex's script steps
  are read for the command inside them. Unknown tools keep their own name, made readable; nothing is guessed.
- **File changes per turn:** "3 files changed · +42 −18", one line per file, each opening to its diff. Counts
  appear only when exact (Codex patches, Claude Code edits), never for whole-file writes or clipped inputs.
- **One live indicator** at the end of the transcript: "Thinking…", "Running command…", "Running tests…",
  "Editing files…", "Waiting for your approval…".
- **Approval cards** sit at the end of the transcript, where the agent waits, instead of in a separate tray.
- **The bottom** depends on what the session can do: a rounded composer with a send arrow inside (it grows
  with your text, keeps drafts per session, Enter sends, Shift+Enter adds a line); or one 35px line:
  "Session ended · Copy resume command", "Not connected" (with how to connect), or "Read-only session ·
  Grok Bot", each with its "Open in …" link where there is one. v1 showed a full-width grey box with a long
  note.
- **Scrolling:** follows new activity only while you're at the bottom, never jumps when groups open or close,
  reopens each session where you left it, and offers a "↓ Jump to latest" / "↓ New activity" pill.
- **Display modes** in Settings → Conversations: Default, Compact, Raw logs (every call under its own name,
  open), and Default / Wide width.
- **Its own dark palette** (`#171717` background, `#212121` surfaces), scoped to the middle panel.

## Sidebar

- **Hiding a bar or session needs no confirmation popup:** it hides at once and a notice offers **Undo**.
  The browser's own `confirm()` boxes (in v1 for hiding, and for turning approvals off) are gone everywhere.

## Tests

- 54 tests, all passing (`npm test`), including `test/approvals.test.ts` for Codex (reviewer gate, hook file,
  queued replies, reviewer threads) and DeepSeek (approvals, questions, first answer wins), and a regression
  test for the Claude Code terminal-answer fix. Tests never touch the real `~/.claude`, `~/.codex` or `~/.dsh`,
  and never start the real Codex.

## Known limits

- No Stop button: none of the agents offers a way to interrupt a turn from outside.
- Codex's yes/no questions (its `request_user_input` tool) don't reach Agent Connector yet; that needs a
  live connection to the Codex app's own channel.
- Replies appear once they're written to the session log; there's no word-by-word streaming.
