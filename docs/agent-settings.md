# Settings → Agents

Choose an integration in the inner rail. At narrow widths it scrolls horizontally. Arrow keys move focus and Enter selects a pane. The original Settings tabs and refresh action stay available.

## Set up Antigravity CLI or Muse Code on Windows

In the desktop app that started the engine, choose **Settings → Agents** and the provider. The model field, session type and usage panel remain available even before a subscription or review. The model picker needs a successful account read. Team is the initial preference only. An existing selection stays in place.

1. Enter the full path of an existing workspace and choose **Check installation**. The app checks the registered CLI and its private copy. If neither is available, choose **Install verified CLI**. This fetches the publisher's Windows x64 build and checks its checksum, signature and staging integrity. It leaves PATH and other clients alone.
2. Choose **Sign in** and complete the vendor's instructions yourself in the **Agent Connector - Sign in** console. For Muse, press Enter there if prompted. Close the window to cancel. If already signed in, skip directly to **Load models**. Choose **Load models** to open an empty session with that provider in your chosen workspace. A sign-in does not confirm an entitlement. If a model list cannot be verified, no test is sent.
3. Choose the exact model and session type. Use simple account and billing labels. Never enter secrets. The CLI runs with your Windows access and can read the workspace. Each test requires explicit confirmation, may cost money and can involve provider retries. Antigravity’s permission check declines actions. If it stops after the first denial, a separate command check requires a fresh decision. Missing evidence keeps the review blocked.
4. Review the live results and the named offline checks. A new review lasts seven days. Another session type for that same setup keeps the existing expiry. The app records the decision locally, then refreshes the choices. Choose **Save changes** to select the reviewed setup. Confirm provider billing, session trust and opening separately. Assign roles on the Team page. Each integration can have one selected session at a time.
5. **Close session** stops the managed process. **Remove selection** also clears automatic startup. Neither action deletes the client or account. Existing reviews expire and may be invalidated by client or profile changes.

**Muse workspace access.** Muse’s [approval mode](https://dev.meta.ai/docs/muse-code/permissions) permits workspace writes without prompting. Connector starts every managed Muse ACP host with [writes and shell disabled](https://meta-models.github.io/muse-code-sdk/1.5/guides/host-operations/). Personal, Collaboration and Team can read files. Team can plan and review work, but cannot change files or run commands. Coding with approval is unavailable. Each outbound Connector tool still needs your approval. These controls constrain Muse’s built-in tools. The trusted client process runs as your Windows user.

Run **Test reply** and **Test read-only access** for each Muse session type. Each test uses a new empty folder outside your project. A tool report or leftover file blocks review. The launch switches enforce the restriction. The test alone cannot prove every action was attempted. Previous reviews do not carry over.

**Muse access.** The [Meta Model API dashboard](https://dev.meta.ai/) has an API keys section. [Additional keys are billed by usage](https://dev.meta.ai/docs/muse-code/subscriptions) separately from a Muse Code subscription. The managed setup requires browser sign-in. Agent Connector has no API key field. [The earlier scripted Muse experiment](muse.md) remains separate.

## Setup

- Claude Code and Codex choose a model for a **specific project** in [New session](model-selection.md). Their model filter here changes the usage summary only. Assign eligible sessions in Team. To change the approval hook here, toggle it, save and review the change.
- Grok Build, Antigravity CLI and Muse Code use the existing reviewed releases. Model labels are display text. A setup binds the installation, build, account, workspace, session type and exact model ID. Resolve ambiguous setups explicitly. The setup picker shows the client version and the review deadline. When models expire at different times it shows the earliest deadline. Review the details before saving.
- A new choice prefers a reviewed Team setup, then Personal when available. A saved selection or existing startup target takes precedence. Remove selection is a separate confirmed action that can stop a session. A selection alone never opens a session, enables billing, approves trust, grants a role or schedules a start.
- Grok's **Load account models** is an explicit metadata read for the current reviewed setup. Third-party models use separate billing. Check plan lists models whose coverage is unclear. A listing grants no entitlement or permission. Additional models still require review. The offline helper does not provide hosted messaging.
- DeepSeek keeps its plugin diagnostics. The [Muse](muse.md) setup remains visible without a subscription. No placeholder control authorizes a provider.
- Active hosted sessions expose their navigation and close controls even with Integration details collapsed. While approval status loads, the page displays Reading… until a switch can show its real state.
- Unsaved choices survive switching panes. Cancel resets the current draft. Leaving Settings prompts before discarding drafts. Startup, trust, billing, duration and lifecycle controls use their own existing actions. Cancel does not undo a confirmed action.

## Usage

The Agents view of `/api/stats` groups the existing events into browser-local periods without returning session identities. Today uses hourly buckets and longer ranges include today. Input includes cache reads and writes. Output already includes reasoning. Missing periods appear as gaps. Open **API usage** to see the report in the same pane. Use **Agent settings** or Escape to return to the card. Changing the model filter affects only usage. In integrations with a launch model picker, set the reporting filter inside the report. A model stays selected even when the next period has no readings for it.

Select a token metric, then hover over the plot or focus it and use the arrow keys, Home or End. Escape dismisses the value first. **View data** lists the exact counts by period. **Exact values** expands the totals and breakdown. A failed refresh is flagged and can retain an earlier reading for the same period. A gap does not mean zero. An adapter can identify requests only when it records a distinct response key. Claude message or request IDs and Antigravity response IDs support that count. Synthetic fallback keys leave the count unknown. Session types are absent from the event ledger, so historical totals stay unclassified.

Account readings cover the provider’s own window. Open the source below the allowance to see other windows, reset times or balances. The desktop owner sees confirmed USD cents grouped by billing source for tasks opened in the selected period. Pending items are separate. There is no reliable join to a model, token event or session type. Provider-managed bills may not appear. Quota and balance readings are separate account snapshots, which may cover different accounts and periods.

### Grok Build and CLI history

Open **Grok Build → API usage**. **Grok Build** shows managed conversations. **Grok CLI** shows the original CLI transcripts and the CLI account’s credits. Each has its own model filter. The Build settings card and model picker use only Build turns. Statistics lists the sources separately.

For installed conversations, Connector records one final usage report per locally issued prompt. It accepts a matching completed turn or the prompt result’s ACP `_meta.usage`, whichever supplies valid totals first. Up to 16 outstanding reports can arrive late while the same pipe remains authorized. Replays, context gauges and intermediate responses do not count. A per-model split must add up to the turn, otherwise the aggregate appears under **Unknown**. Without a split, the confirmed session model is used. Request counts remain unknown. The ledger contains numeric usage, model, time and opaque local keys. Closing the session leaves the totals available. CLI transcripts remain in a separate home.

The desktop can show the [shared weekly allowance](https://docs.grok.com/build/agents-window/help/models-and-usage/usage-limits) for included models from Grok Bot’s local cache. This requires the same personal Cursor account, a current reviewed conversation setup, an explicit unified paid plan and a fresh reading. The pool includes activity in other Grok apps. A CLI balance, a trial or a legacy plan cannot supply it. If unavailable, check Usage in the Grok dashboard. Refresh agent status to reread the cache. No new provider request is made. This display has no role in launch checks or billing.

**Historical recovery.** Earlier Workbench totals were held in memory. The managed storage examined had prompt history and diagnostics but no compatible usage transcript or verified turn counters. Those turns remain gaps. Neither account percentages nor prompt counts can reconstruct tokens. No historical import or database migration is required.

## Verification

After building the web app, run `node experiments/ui-components/capture.mjs --agents-only --out dist/agents` for the synthetic six-agent matrix. Use `--checks --out dist/settings` for the wider Settings rehearsal. The fixture uses an in-memory ledger and scripted launchers. No real account is needed.
