# Changelog

Every notable change to Agent Connector, newest first. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/) (0.x while the stages in the README are being built).

**How to keep it:** add each change under **Unreleased** as it's made (in Added, Changed, Fixed or
Removed). When a version is released, rename Unreleased to that version and date, start a new empty
Unreleased above it, set `version` in `package.json`, and add its compare link at the bottom. Planned work
that isn't built yet stays under **Unreleased → Planned** until it ships.

## [Unreleased]

### Planned

- **Stage 5: screen-edge HUD** (Electron): the always-visible strip at the edge of the screen showing who is
  working, who is waiting, and the limits.
- **Stage 6: statistics**: token use over time, by agent and model.
- **Stage 7: MCP messaging** between agents.
- **Codex questions**: show Codex's yes/no questions (its `request_user_input` tool) as cards; needs a live
  connection to the Codex app's own channel.

## [0.2.1] - 2026-11-29

### Added

- **Measured file changes per turn.** When an agent's log marks a turn's start and end, Agent Connector takes a
  snapshot of the workspace before and after and compares them, so a turn's changes are real however they were
  made (edit tools, shell commands, scripts, git): added, modified, deleted and renamed files, binary files,
  exact net +/− counts, and each file's diff. A file changed and put back shows no change. Works the same for
  Claude Code, Codex, DeepSeek Harness and Grok CLI. Snapshots live in a separate store in Agent Connector's
  data folder (the project's own git, index and files are never touched), skip git-ignored files, dependency
  folders, build output, `.env` files, logs and large binaries, and only the latest state of each workspace is
  kept; each turn keeps just its result.
- **How sure a result is**, shown in the conversation: complete (totals and per-file counts); partial (the
  engine saw the turn after the agent had started working: files only, no counts); shared (another session
  was active in the same folder: files the turn's own tool calls named are attributed to it, the rest are
  listed separately as not attributed).

### Changed

- Turns that weren't measured (they ran before this, or in a folder that isn't tracked, like a home folder)
  show **Observed file changes · partial** from their edit tool calls, with no totals or per-file counts.

## [0.2.0] - 2026-11-29

### Added

- **DeepSeek Harness approvals and questions** through its plugin: each one appears as a card, and whichever
  side answers first wins; the other side's prompt closes. Reinstall the plugin with
  `npm run dsh-plugin:install` to get it.
- **Codex replies** through Codex's own message queue (`thread/queue/add`); a conversation no app has open is
  woken in the Codex app. The reply status follows it to "Delivered".
- **Codex hook trust check**: Agent Connector asks Codex whether its approval hook is trusted, and Settings and
  the top bar say so when it isn't, with how to fix it.
- **Open in Codex ↗** for Codex conversations.
- **Settings**: a Codex approvals switch, a DeepSeek approvals section, and **Conversations** display modes
  (Default, Compact, Raw logs) with Default / Wide width.
- **Conversation panel redesign**:
  - tool calls grouped into one-line activity summaries ("Ran 2 commands, edited 1 file"), folded once done,
    each call a short row with its output merged in;
  - one labelling layer for every agent's tools ("Ran `npm test`", "Read `App.tsx`", "Navigate to page"),
    with icons for commands, tests, edits, reads, searches, browser and MCP tools, and errors;
  - a file-changes summary per turn, with line counts only when exact;
  - Markdown for the agent's replies (code blocks with Copy);
  - one live status line ("Thinking…", "Running tests…", "Waiting for your approval…");
  - approval cards at the end of the transcript, where the agent waits;
  - a light composer with the send arrow inside, keeping drafts per session;
  - one-line bottom states for ended, not connected and read-only sessions;
  - scrolling that stays put while you read, reopens each session where you left it, and offers
    "Jump to latest" / "New activity".
- **Undo** after hiding a bar or session in the sidebar.
- Tests for Codex and DeepSeek approvals, Codex replies and reviewer threads (54 tests in all).

### Changed

- The conversation panel uses its own dark palette (`#171717` background); the sidebars, top bar and right
  panel keep the app's.
- Ended, read-only and not-connected sessions show a single 35px line instead of a full-width grey box.

### Fixed

- A Codex approval card no longer disappears while Codex is still waiting (a script that yields after 30
  seconds was taken as an answer).
- A Claude Code approval card no longer disappears when an identical call was made and finished moments
  before the request.
- Codex's approval-reviewer ("guardian") threads are no longer listed as conversations, and no longer take
  messages that would sit in a paused queue.

### Removed

- The browser's own confirmation popups (for hiding sidebar items and turning approvals off).

## [0.1.0] - 2026-11-29

The first version on GitHub (commit `3347e7b`).

### Added

- **Workbench** served from this computer: every Claude Code, Codex, Grok CLI, Grok Bot and DeepSeek Harness
  session grouped by project, with its tokens, model and conversation.
- **Claude Code approvals**: permission requests, questions and plans answered in the page (approval hook).
- **Codex permission hook**: Codex's approvals through the same hook (`npm run hooks:install -- codex`).
- **Replies** into Claude Code (plugin) and DeepSeek Harness (plugin) sessions.
- **Plan limits** for Claude Code, Codex, SuperGrok and Grok Bot, and the DeepSeek Platform balance, as usage
  rings in the top bar and a panel on the right.
- **Sidebar**: bars per project that fold, rename, hide, reorder by drag or keyboard; resizable, collapsible to
  a rail with flyouts; agent logos with status dots.
- **Top bar**: usage rings with hover cards, Settings (theme, Claude Code approvals), and an attention area for
  requests waiting.
- **Open in Grok Bot / DeepSeek Harness** links.

[Unreleased]: https://github.com/nightwindtilldawn/agent-connector/compare/005d546...HEAD
[0.2.1]: https://github.com/nightwindtilldawn/agent-connector/compare/a6619e2...005d546
[0.2.0]: https://github.com/nightwindtilldawn/agent-connector/compare/3347e7b...a6619e2
[0.1.0]: https://github.com/nightwindtilldawn/agent-connector/commit/3347e7be93df841245bef0780e0689c5023a126a
