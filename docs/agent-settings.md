# Settings → Agents

Choose an integration in the inner rail. At narrow widths it scrolls horizontally. Arrow keys move focus and Enter selects a pane. The original Settings tabs and refresh action stay available.

## Setup

- Claude Code and Codex choose a model for a **specific project** in [New session](model-selection.md). Their model filter here changes the usage summary only. Assign eligible sessions in Team. To change the approval hook here, toggle it, save and review the change.
- Grok Build and Antigravity CLI use the existing reviewed releases. Model labels are display text. A setup binds the installation, build, account, workspace, session type and exact model ID. Resolve ambiguous setups explicitly. The setup picker shows the client version and the review deadline. When models expire at different times it shows the earliest deadline. Review the details before saving.
- A new choice prefers a reviewed Team setup, then Personal when available. A saved selection or existing startup target takes precedence. Remove selection is a separate confirmed action that can stop a session. A selection alone never opens a session, enables billing, approves trust, grants a role or schedules a start.
- Grok's **Load account models** is an explicit metadata read for the current reviewed setup. Third-party models use separate billing. Check plan lists models whose coverage is unclear. A listing grants no entitlement or permission. Additional models still require review. The offline helper does not provide hosted messaging.
- DeepSeek keeps its plugin diagnostics. [Muse](muse.md) can be checked locally but has no live launch support. No placeholder control authorizes a provider.
- Active hosted sessions expose their navigation and close controls even with Integration details collapsed. While approval status loads, the page displays Reading… until a switch can show its real state.
- Unsaved choices survive switching panes. Cancel resets the current draft. Leaving Settings prompts before discarding drafts. Startup, trust, billing, duration and lifecycle controls use their own existing actions. Cancel does not undo a confirmed action.

## Usage

The Agents view of `/api/stats` groups the existing events into browser-local periods without returning session identities. Today uses hourly buckets and longer ranges include today. Input includes cache reads and writes. Output already includes reasoning. Missing periods appear as gaps. Open **API usage** to see the report in the same pane. Use **Agent settings** or Escape to return to the card. Changing the model filter affects only usage. In integrations with a launch model picker, set the reporting filter inside the report. A model stays selected even when the next period has no readings for it.

Select a token metric, then hover over the plot or focus it and use the arrow keys, Home or End. Escape dismisses the value first. **View data** lists the exact counts by period. **Exact values** expands the totals and breakdown. A failed refresh is flagged and can retain an earlier reading for the same period. A gap does not mean zero. An adapter can identify requests only when it records a distinct response key. Claude message or request IDs and Antigravity response IDs support that count. Synthetic fallback keys leave the count unknown. Session types are absent from the event ledger, so historical totals stay unclassified.

Account readings cover the provider’s own window. Open the source below the allowance to see other windows, reset times or balances. The desktop owner sees confirmed USD cents grouped by billing source for tasks opened in the selected period. Pending items are separate. There is no reliable join to a model, token event or session type. Provider-managed bills may not appear. Quota and balance readings are separate account snapshots, which may cover different accounts and periods. Grok token history comes from the CLI reader and does not measure every hosted session.

## Verification

After building the web app, run `node experiments/ui-components/capture.mjs --agents-only --out dist/agents` for the synthetic six-agent matrix. Use `--checks --out dist/settings` for the wider Settings rehearsal. The fixture uses an in-memory ledger and scripted launchers. No real account is needed.
