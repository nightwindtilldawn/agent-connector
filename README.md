# Agent Connector

One Windows workbench for Claude Code, Codex, DeepSeek Harness, Grok CLI, Grok Bot and Antigravity Desktop.

## Shared Memory

Ordinary Codex and Claude Code sessions use [Shared Memory through MCP](docs/ordinary-mcp-memory.md). In Settings → Knowledge, owners can pair individual sessions in Manual mode or explicitly authorize eligible local integrations in Project Trusted mode. Existing projects remain Manual. No private record is shared automatically.

On the desktop, open **Settings → Knowledge → Memory viewer** for an available enrolled project. This read-only view updates after system changes and checks again about every 15 seconds while visible. Closing it stops those reads. Opening it gives no one access and runs no agents.

- **Memory map** opens on **Shared preview**. Switch to **Project** to explore the filtered page in groups of four, or **Linked records** to inspect one selection. Direct contributions from agents appear in Shared preview. Observations are citations from agent tasks and can be empty even when there are contributions.
- **Universal graph** combines owner records, observations and shared records for the enrolled project in one desktop owner view. An identical shared revision appears once. Private corrections and earlier shared copies stay distinct. The force-directed graph groups related records under topic labels and sizes each dot by its number of links. Solid lines show citations and versions. Dashed suggestions explain the source path or words in common. Reported corrections reference an exact contribution revision and digest, and remain unverified. [Explore the graph](docs/memory-graph.md). The graph reads up to the newest 500 entries per source and warns when more are available in the individual views. Searching this view filters the loaded graph.
- **Reasoning** exposes correction grounds, earlier or later revisions and exact citations where recorded. A citation does not establish agreement or verification. Agent observations and contributions remain unverified.
- **Library** filters the current page. **History** compares the newest revision on the page with a shared copy there or the preceding revision. Page through older revisions for longer histories.
- **Shared preview** shows only the current Shared Memory set, including pinned copies and contributions. It omits private history. Actual session access still requires permission. The separate task collection remains governed by its own rules.

## Run

Needs Node.js 24 or later.

```sh
npm install
npm start          # builds the page, starts the engine, serves http://127.0.0.1:4321
npm run open       # opens the workbench in your browser with a one-time sign-in link
```

After updating a checkout, if `package-lock.json` changed, quit Agent Connector from the tray before running
`npm ci`. This replaces `node_modules` with the locked dependencies. On the next launch, `start.cmd` uses
Electron's own installer to fetch a missing executable. It leaves an existing installation in place.
If the build fails, check the error above the launcher's recovery message.

**As an app:** double-click `start.cmd` (or `npm run app`). Agent Connector opens in its own window with a tray icon
by the clock; Windows may tuck the icon into the overflow (^). Closing the window hides it to the tray; **Quit** is
in the tray icon's menu. Opening it again brings the window forward. The app uses the engine if one is running
(and leaves it running when you quit), or starts one and stops it on Quit. Any agent waiting on a card then asks
in its own window. Links open in your browser. `npm start` still serves the page in the browser: sign a browser in once with the
tray's **Open in browser** or `npm run open` (the workbench answers no one else).

**Floating notifications.** Choose **Traditional strip** or **Agent HUD** in **Settings → Notifications**.
Both show one entry per waiting session and open the conversation in the Workbench, where you can answer.
The strip defaults to five visible rows. **Show more** expands the list. The HUD shows remaining allowances
around agent logos and counts waiting sessions in amber. Select an agent for details or the bell for all waiting
sessions. Message activity never adds to the waiting count.

Drag the grip or use its arrow keys to dock. Each style remembers its position. Privacy mode hides session
names and workstreams. You can show working sessions and finished turns separately, dismiss local finished
reminders and expand remaining allowances. See [controls, evidence and limits](docs/notification-design.md).

**The global shortcut.** **Ctrl+Alt+A**, from any app, opens the highest-priority waiting session
(even while a row stays under your pointer), or, with nothing waiting, brings the workbench forward on the conversation and draft you
left. Change it or turn it off in **Settings → Notifications**; if another app holds the key you pick, the old one
keeps working and Settings says so (`app/shortcut.mjs`).

One engine runs per data folder. Starting a second engine for the same folder leaves the first one running.

If Codex has worked in this folder, its Windows sandbox has given it a low-integrity label that every file inside
inherits, and Electron can't start from a file with that label. `start.cmd` and `npm run app` set Electron's own
files back to medium first (`app/prepare.mjs`); the folder keeps its label, so Codex's sandbox keeps working.

For development, run `npm run engine` in one terminal and `npm run dev:web` in another.
Use `npm run open -- --dev` to sign in to the hot-reload page at http://127.0.0.1:5173. `npm run check` runs lint and formatting checks
([Biome](https://biomejs.dev), settings in `biome.json`), type checks and tests. Windows CI also runs `npm run build:web`. `npm run format`
formats the code; `npm run lint`, `npm run typecheck` and `npm test` run one part each. Lint and formatting skip `experiments/`.
`npm run test:knowledge-ui` checks the Knowledge page in a real Electron window. Neither `npm run check` nor CI runs it. After a web build, `node experiments/knowledge-workbench/check.mjs --viewer` rehearses the desktop viewer with synthetic memory and saves screenshots in `dist/viewer`.

[Running tests and checking cleanup](docs/suite-cleanup.md) covers the test runner, temporary folders and synthetic sign-in windows.

`node test/inventory.ts` lists the test files selected locally and across the Windows CI shards, their direct
experiment imports, PowerShell tests, separate offline contracts and remaining manual experiment scripts and helpers.
It reads source without running those scripts. CI checks that the file selections agree and every shard runs once.
Classify new tests outside discovery in [the inventory](test/inventory.ts) after reviewing their side effects.
Tests needing installed clients, accounts or other authorization stay separate. A listing grants no permission to run them.

Selecting a conversation puts its link in the address bar. Bookmark it or use Back and Forward to revisit
sessions. A link such as `http://127.0.0.1:4321/?session=claude%3As1` can open a conversation older than
the 300 shown in the sidebar. These links work on the computer that holds the session.

## Approvals

Requests an agent waits on show as cards in the page; whichever side answers first wins, and the
other side's card goes away. Each agent's way in, switched on in **Settings** (the gear by the name):

| Agent | How | Turn on |
| --- | --- | --- |
| Claude Code | `PermissionRequest` hook in `~/.claude/settings.json` (permissions, questions, plans) | Settings, or `npm run hooks:install` |
| Codex (app and CLI) | The same hook in `~/.codex/hooks.json` (permissions) | Settings, or `npm run hooks:install -- codex`; then in Codex: **Review hooks** → **Allow all** |
| Codex questions | Read from session logs (`request_user_input_async`). Dismissal stays local. Queued answers require Codex Provider Managed authorization. | [Billing compatibility](docs/billing-qualification.md) |
| DeepSeek Harness | The plugin's `asks/` folder (approvals and questions) | `npm run dsh-plugin:install` |

`hooks:remove` (with `-- codex` for Codex) takes a hook out; a copy of each file from before the first
change is kept as `*.agent-connector-backup`. While the engine is not running, the hook does nothing and
the agent asks on its own as usual. A Codex turn whose approvals go to another reviewer
(`approvals_reviewer` other than `user` in its session log) is never held. An answer given in Codex ends the
hook, which takes the card away; one given in Claude Code's terminal shows up in its transcript and does the
same.

**What's waiting** is counted once per session (`web/src/waiting.ts`): a session with a card, or one Claude
Code reports as waiting without one. The tab title and the top bar show the same number, and the top bar's
button opens the session waiting longest, sessions with cards first.

A Codex question stays open after its turn ends, as in the Codex app, until its answer or any other message
from you appears in its log. With Codex Provider Managed already authorized, select the answers or type
your own, then choose **Send answers** once. Connector submits them to that thread. A busy thread can
finish its current turn first. No second submission in Desktop is needed.

**Queued** means Codex accepted the submission. **Delivered** means the same thread recorded that
client message ID as a completed user message. It does not mean the agent finished its next turn.
**Delivery failed** allows an explicit retry while the question is still open. **Delivery uncertain** means
the queue returned no reliable acknowledgement, delivery has taken over five minutes, or Connector
restarted during submission. Connector keeps checking without resending. A temporary owner-only receipt
in the local ledger retains the answers for up to 24 hours from submission, or 30 seconds after confirmation.
The normal thread history remains in Codex. Skip stays local. Permission hooks are separate.

Adding an agent: a hook in the same layout needs a parser (`src/agents/<agent>-requests.ts`) and its name
in `HOOK_AGENTS` (`src/hooks-install.ts`) and the hook route; a plugin-style agent writes asks like
DeepSeek's (`src/deepseek-asks.ts`). `Requests.add` takes each agent's own `respond`.

## New native session

In the Windows desktop Workbench, select **+** beside Workspace. Confirm a verified local project root, provider and session name. **Create session** opens a blank conversation. No prompt is sent. Only open a trusted project because the provider can load its normal plugins and hooks. Existing Provider Managed settings are required. No billing mode, messaging permission, task assignment or workstream placement changes.

- **Model** lists what the installed client itself offers for your account. **Default** leaves the choice to the client. If the list can't be read, the session can still open with the default. You choose the model when the session starts. Switch it later in the client. See [model selection](docs/model-selection.md).
- Codex saves a named thread through its installed app-server. A later reply can wake Codex Desktop.
- Claude Code opens its interactive terminal. Keep it open for native trust and setup prompts. The plugin must check in and the verified native session must match the project. Before the first transcript, Workbench can rediscover an open terminal after a restart. The engine keeps up to 64 pending launch IDs, folder digests and timestamps in its local data folder. Lookup ignores records older than 24 hours and never opens another terminal. Once indexed, the regular conversation takes over. Activity in the terminal is outside Connector budget control.
- If the 24-hour recovery window expires or the record is unavailable, check the existing Claude terminal before starting another session. Native clients use profile and system paths. Engine-only provider overrides, proxies and custom certificate environment variables are not passed through.
- Close the dialog before choosing **Create session** to cancel. After confirmation, closing it stops the lookup only. It leaves the native session running. A native trust prompt must be answered in the provider window.
- If indexing or setup takes time, **Check again** looks for the same session. If the launch result is uncertain, check the native app and recent sessions before creating another.

## Replying

A reply can start a turn that is charged, so billing settings decide first. Claude Code and Codex replies need **Provider Managed** for that
provider in **Settings → Usage & Billing**. See [billing choices](docs/subscription-only.md).

The reply box under a conversation sends your words as the session's next message, for the agents that can
take one. While the agent works, the line under the box says the message waits for the turn to end.

**Claude Code.** 
`npm run plugin:install` installs the small Claude Code plugin in `claude-plugin/` for your user, so every
Claude Code session loads it (`npm run plugin:remove` takes it out, `npm run plugin:status` checks).
A session running it checks in with the engine, and the page shows a reply box under its conversation.
What you send goes in as your next message once Claude is done with its current turn. Slash commands
are typed in the terminal. Sessions that were already open before the install need `/reload-plugins`.

**Codex.** Nothing to install: the reply goes into Codex's own queue (`thread/queue/add`, the one the Codex app
fills when you type while it works), through a short-lived `codex app-server` (`src/agents/codex-send.ts`).
If no app has the thread open, the Codex app is asked to wake it. Codex's approval-reviewer threads take no
messages.

DeepSeek Harness and Antigravity Desktop replies remain blocked by billing policy.
Grok CLI and Grok Bot sessions are read-only in the workbench.

**Stop.** While a session's turn runs, a square **Stop** button next to the box stops it, for the agents whose
integration can (today: Claude Code, through its plugin's `$.turn.abort`; sessions opened before the update need
`/reload-plugins`). Only a turn that was already running when you clicked is stopped, never a newer one. After a
stop, Claude Code refuses messages from Agent Connector until you type in its terminal (its own rule, so a
plugin can't restart work you stopped); the box says so and waits until the session runs again.

**Open in {app}** under the box, and in the bar of a session that ended, opens the session in the agent's own
app where it has one: Codex, DeepSeek Harness and Grok Bot (`src/open-app.ts`).

## Run Plan

Select a session to see its latest run in the right panel. **Plan** shows the objective and what the agent reported about its plan: a checklist, Codex's running summary, or both. Select a step to open its source event, or choose an earlier revision. Completion is reported by the agent and never inferred from conversation text. When the latest run hasn't reported a plan, the most recent earlier one is shown under **From an earlier run**. **Details** contains session information, token usage and quota readings.

Claude Code's successful `TodoWrite`, `TaskCreate` and `TaskUpdate` records are read, but interactive Claude Code sessions aren't offered those tools. Codex's `update_plan` and Codex Desktop's `update_running_summary` are read. Any agent connected through the relay can also publish its checklist with Agent Connector's `publish_plan` tool. See [Run Plan in ordinary work](docs/run-plan.md).

## Usage & Billing

**Claude Agent API billing** is available as an [offline budget example](docs/api-funded-routes.md) in Settings → Usage & Billing.
Try a sample approval, simultaneous requests or a missing usage report. Live requests remain off.

**Before upgrading**, read the [rollout and owner configuration steps](docs/subscription-only.md). Migration 23 pauses native delivery by default. The desktop app offers **Defer** before migration. DeepSeek and Antigravity Desktop sends and Claude memory tasks remain unavailable even after configuration.

See the [provider qualification and compatibility report](docs/billing-qualification.md) for tested client capabilities, remaining gaps and the rollout decision.

Only the desktop owner can save changes in **Settings → Usage & Billing**. A paired browser can inspect them. A provider inherits the global defaults or uses its own complete override. Each provider gets a separate monthly allowance shared across the payment sources the owner selects. The engine never buys credits.

| Mode | Admission and stopping |
| --- | --- |
| Subscription Only (default) | Require fresh proof that the turn is included and paid fallback is disabled. |
| Strict Budget (default when switched off) | Require a provider guarantee covering the whole paid task, including retries and fallback. Reserve that maximum before dispatch. |
| Monitored Budget (explicit opt-in) | Reserve up to the task budget from the remaining monthly amount. Request cancellation at the configured percentage of this reservation or the monthly budget. Delays or failed cancellation can cause overspending. There is no guaranteed maximum. |
| Provider Managed (provider override only) | Explicit desktop owner acceptance of provider-controlled billing for supported queues. Connector imposes no spending limit, metering or automatic stop. |

Both budget modes allow verified local inference. In those modes purchased credits, overage and API billing require separate source selection and positive USD budgets. Each Connector-started turn counts as one task. The UTC month at admission owns the charge. A change requests cancellation of affected paid work. The ledger retains each reservation through failure, stop and restart until a final task-specific charge replaces it, including overshoot. Unresolved prior months block new paid starts.

**Compatibility warning.** Codex and Claude Code native messages and replies, including pending native fallback, can incur charges under Provider Managed. The Codex override also covers queued question answers. The Grok override covers [Grok Build sessions you open yourself](#your-own-grok-build-sessions). The Antigravity CLI override covers [reviewed CLI sessions](#antigravity-cli). Disabling Subscription Only alone leaves Strict Budget selected. Provider Managed applies to supported queues across sessions until revoked. Existing work can still run after revocation, incur API or overage charges, use credits or trigger the provider’s existing automatic refill. Provider-controlled charges are excluded from Connector budget totals. Explicit pull collection remains available under existing permissions and retention rules.

Workbench Claude memory tasks are also disabled. The qualified profile cannot establish that extra usage is off before bootstrap. Trust withdrawal remains available. Stops, passive usage readings and collecting replies remain available. Agent Connector cannot control work started externally.

Budget adapters declare supported sources in `BillingCapability`. They bind the engine’s unique billing ID to one operation, read a fresh zero baseline without generating a turn, report cumulative estimated USD cents, cancel that specific operation and report its definitive charge. The engine polls once a second, rejects readings ten seconds old or from the future, and treats a three-second read timeout as lost usage. Missing or unreliable data stops the task and blocks new paid work for that provider pending settlement. Usage windows and shared wallet balances are informational. Only a guaranteed adapter may declare a strict maximum. Audit records contain decisions and amounts without prompt text.

A missed cancellation keeps the reservation open and later estimates still count. A delayed final receipt can settle the task after an outage. A charge above a strict guarantee blocks that provider across months. Recovery requires adapter requalification and a reviewed corrective change. Editing the budget cannot clear a breached guarantee. The desktop authorization boundary assumes a trusted engine, local user and ledger. It cannot prevent direct provider calls or edits made outside Agent Connector by another program with the same OS privileges.

Experiment R1 and owner-authorized operations keep their own restrictions. No billing setting grants permission to run an experiment or relaxes its spending rules.

## Plan limits

The right-hand column and the top bar show how much of each plan window is used and when it resets.
Claude: Claude Code's own record in `.claude.json` when it is under a minute old, otherwise Claude Code's
engine is asked (`get_usage`, no model turn, no tokens), every 4 minutes or on **Refresh** (at most once a
minute). Codex: `codex app-server`, or the limits its last session recorded. Grok CLI: its credits
from xAI's billing endpoint, with the sign-in the CLI keeps (only while that token is fresh; the CLI
renews it when it runs). Grok Bot: the weekly quota the app caches. A failed read keeps the
last numbers and says why. Readings are kept in `quotas.json`.

## Grok Build in Workbench

### Your own Grok Build sessions

On Windows x64, the desktop app can open a Grok Build session on your own Grok account. It is off until you have reviewed the installed client for that session type, selected the release under **Settings → Integrations → Grok Build**, set Grok to Provider Managed and trusted it for one session. Only you start turns in an owner or coding session. In a collaboration session, approved agents can too, after a separate acknowledgement. Turns can be charged, and Connector cannot limit the charges. Choose **Session type** and **Model** on the **Grok Build** pane. Select **Save changes**, check **Review setup** and confirm with **Save changes**. **Load account models** lists the signed-in client’s choices and distinguishes Grok subscription eligibility, separate third-party usage and uncertain coverage. [Model reviews and billing](experiments/grok-acp/after-first-exchange.md#account-models-and-billing) explains these labels. The card also offers **Team** after a separate review. A Team session can lead, work or review under the project's permissions. A messaging approval never grants those tools. Sessions need fresh trust by default. Only Team offers an additional opt-in for one fresh session when the desktop app starts its engine. No roles or conversations carry over. [Setup and first session](experiments/grok-acp/after-first-exchange.md#everyday-setup-on-the-owners-account)

### Trusted Local offline rehearsal

On Windows x64, the desktop app offers **Settings → Integrations → Grok Build → Integration details → Offline sessions → Grok Build · Trusted Local**. This is a separate, optional test with the pinned unified 2.0.15 client. The process runs as your account and can read outside the selected folder without asking. A temporary home does not enforce filesystem or network isolation. Review the disclosure, installation and build before deciding. This consent applies only to the offline configuration until withdrawal or engine restart. No other provider's trust applies.

On a new installation, **Run offline check** requests permission for a single disposable test. It sends two synthetic messages under a temporary zero-budget policy, interrupts one and confirms cleanup. It leaves trust off. A second acknowledgement and **Allow offline use** are required before opening your own session. A matching filename and version alone do not qualify this computer.

The selected folder is a label. The native client gets a disposable workspace and a generated marker per message. Your typed text stays in the Workbench's in-memory transcript. A scripted local responder streams a fixed reply without forwarding it. You can stop a turn, close the session or withdraw trust during startup. Close one Grok profile before opening the other.

Subscription Only blocks local replies. For a disposable test, the **Grok Build (offline)** provider override can use Strict Budget with zero task and monthly amounts and no paid sources while the session is open. No global change is needed. The offline route cannot authorize provider billing. It exposes no peer delivery, MCP relay, Shared Memory, hosted account or recovery. [Implementation and test record](experiments/grok-acp/offline-product.md)

### Retired connection check

The former **Managed helper** is gone. An old `AGENT_CONNECTOR_GROK_ACP_WORKSPACE` has no effect.
Keep your reviewed installation and `AGENT_CONNECTOR_GROK_ACP_EXE` for discovery. They grant no
permission to start a session. Cursor-backed sessions, history and Trusted Local retain their
existing identities. Only a saved, valid Team startup approval can start a Grok session at desktop startup.
There is no migration of offline permissions or automatic removal of old temporary folders.

## Grok

Grok CLI sessions are read from `~/.grok/sessions/…/updates.jsonl` (tokens per finished turn, the title
from `summary.json`, open sessions from `active_sessions.json`). Sessions opened in Grok Build itself
are read from `~/.grok/agent-host-daemon/sessions/…/meta.json` and listed view-only. A conversation
appears when the host has written its transcript and the workspace is unambiguous. Session details
show tokens reported by that daemon. Usage counts them once under Cursor. Finding a session does not grant messaging or
Team rights. Grok Bot's bots and their conversations come from the app's own cache in
`%APPDATA%\Grok Bot\sand-client-persistence`; their tokens are kept only on Cursor's servers, so Grok
Bot sessions show none.

## Antigravity CLI

New Antigravity sessions run through `agy acp` and open from the **Antigravity CLI** setup in **Settings → Integrations → Antigravity** after your own review.
conversations, coding with a card for each edit and command, and collaboration with other agents. The billing row is
`antigravity-cli`. No live session has run yet. [Antigravity CLI sessions](docs/antigravity-cli.md) has the setup steps.

## Antigravity Desktop

Antigravity Desktop conversations and their indexed user and assistant messages are read from
`~/.gemini/antigravity/conversation_summaries.db`. Local message records and transcript steps
put sidecar prompts in conversation order. An installed sidecar can report plan usage for the
top bar. Statistics reads token usage from each conversation’s own file.

Workbench replies and peer delivery are disabled. The [offline Desktop rehearsal](docs/antigravity-desktop.md)
uses a disposable ledger and a scripted peer. Its `antigravity-desktop` billing row is separate from
the Antigravity CLI’s `antigravity-cli` row. Neither authorizes a live Desktop conversation.

## DeepSeek Harness

Sessions are read from `~/.dsh/sessions/<workspace>/<session>/session.v4.jsonl`, or its compressed
`.jsonl.zstd` copy once the session goes cold (both read as the same text, so nothing counts twice).
A forked session leaves its parent's history out, and a retried call counts once. The balance is the
DeepSeek Platform account's wallets, read with the sign-in the Harness keeps and sent only to
platform.deepseek.com.

Balances stay in the currencies the Platform reports. References and observed balance decreases are kept per
sign-in, wallet and currency in `balances.json`. The Platform's answer doesn't name the account, so the
sign-in identifies it: a digest of the token, never the token. A new or refreshed sign-in can't be confirmed to
be the same account, so it starts its own references and history, and the earlier sign-in's are kept apart,
never merged. The decreases are what this computer saw the balance go down between checks, not billed spending.

Live sessions are written compressed too, one zstd frame per write; every frame is read.

**Replying.** `npm run dsh-plugin:install` copies `deepseek-plugin/agent-connector.mjs` into the data folder
and adds one marked row to `~/.dsh/cordis.patch.yml`, which loads it into every Harness host (the Desktop
app's included). Open sessions then check in. Billing blocks replies to them in every mode today,
because this channel can neither enforce a spending limit nor prove a turn is local. `npm run dsh-plugin:remove` takes the row out (and deletes the file if it held only that row).

## File changes

Each turn that starts while the engine runs is measured: a snapshot of its workspace when the agent's log
marks the turn's start, another at its end, compared (`src/workspace-snapshots.ts`, `src/turn-changes.ts`).
Snapshots go to a shadow git store in the data folder (`snapshots/`), never the project's own git, and skip
git-ignored files, dependency folders, build output, `.env` files, logs and large binaries; home-level
folders and trees over 20,000 files aren't tracked. A result is **complete**, **partial** (the turn was seen
late) or **shared** (another session worked in the same folder; only files the turn's tool calls named are
attributed to it). Your own edits during a turn can't be told apart from the agent's. A turn that wasn't measured
(it ran while the engine was off, or in a folder that isn't tracked) shows what its edit tool calls changed,
labelled partial, with no counts; commands and scripts may have changed more. What each turn changed is kept for
30 days, then dropped (when the engine starts and once a day); an older turn shows what its edit tool calls
changed, the same way.

## Agent messaging

Agent messaging is off by default. Turn on **Agent messaging** in **Settings → Access & Security**.
The engine recognizes Git repositories automatically. You can also register a project folder.
For different projects, allow the sender's project to contact the recipient's project.
With **Require first-contact approval** on, new pairs wait for your decision in **Messages**.
**Allow first contact within selected projects** starts empty. Review and confirm each project
individually. Eligible sessions in that project, including new sessions and linked Git worktrees,
can then message one another without a prompt. Existing billing and access checks still apply.
Workstream placement has no effect. Consent covers ordinary messages only. Task offers, tools
and execution retain their own controls.

Project consent requires verifiable local fixed NTFS storage. Temporary verification failures
suspend automatic contact. Replacing the root or shared Git metadata, or unregistering a folder,
requires fresh consent. Removing a selection preserves explicit pair approvals.
Use **Ask again for this pair** in message details or **Messaging → Session pairs** to withdraw
one pair's approval even inside a selected project. This exception is inactive while the global
first-contact requirement is off.

Opposite directions share one pending contact. Windows sharing a browser profile coordinate
one announcement per interval. Separate profiles or devices can announce independently.
If Web Locks or local storage are unavailable, the pending contact stays visible in the
inbox and Messages without an automatic announcement.
Each message keeps its own decision and deadline. Approving a pair persists even if the
selected message cannot be sent. Declining one message leaves the other untouched.

Claude Code and Codex use the Agent Connector MCP relay. Install the Claude Code plugin for that
client, run `npm run relay:install`, then reload the Claude Code plugin or start a fresh client
session. Check the setup with `npm run relay:status`. For Codex, you can approve an optional
project-local instruction that tells it where to send a reply. The instruction grants no messaging
authority. [Project-local bootstrap example](experiments/participation-skill/bootstrap-standalone.md)

Select a message to see its sender, recipient, exchange and delivery evidence. **Delivered** means
the recipient runtime observed delivery. Task completion needs separate evidence. **Send Again**
creates a new linked message, rechecks current permissions and budget, and may repeat work at
the recipient. **Stop** prevents further sends on that exchange. Purging under **Settings → Access & Security**
clears retained local content. Retry pending cleanup there if a channel file was busy. External
transcripts and provider-held copies cannot be recalled.

An answer normally arrives as the requesting session's next message, after its current turn. A session
that keeps working in its turn and wants the answer there sends with `reply_delivery: "pull"` and checks
with `get_replies`: while its turn runs the answer waits for it (**Waiting for pickup**), and once the turn
is over it goes as a message instead. Each answer arrives one way only. See
[the pull replies design](docs/pull-replies-design.md).

## Finding project evidence

In **Settings → Knowledge**, enroll a registered project and save an owner submission. Under **Find project evidence**, enter part of an excerpt and select **Search**. Open a match to see its full text, source ID, revision ID, SHA-256 digest and observation time. The lookup uses literal substring matching across current excerpts. ASCII letters match regardless of case; other characters match as entered. Corrections replace older search results, and withdrawal ends access to the enrollment. Agent access remains separately gated.

## Layout

Small shared helpers in `src/` have no row.

| Path | What it does |
| --- | --- |
| `src/main.ts`, `src/config.ts` | Starts the engine; where things live, each path with the environment variable that overrides it |
| `src/engine.ts` | Finds log files, reads only what is new, writes to the ledger |
| `src/db.ts`, `src/migrations.ts` | The SQLite ledger (Node's built-in `node:sqlite`) in `%LOCALAPPDATA%\agent-connector`, and its schema versions |
| `src/agents/` | What is particular to one agent: reading its logs (`types.ts` is the contract, `index.ts` the list), requests, questions, quota and installed client (`client-adapters.ts`) |
| `src/requests.ts`, `src/deepseek-asks.ts` | Requests waiting for you, from every agent; DeepSeek Harness's asks |
| `hooks/claude-hook.mjs`, `src/hooks-install.ts` | The permission hook Claude Code and Codex run, and adding or removing it in their settings |
| `claude-plugin/`, `src/claude-channel.ts`, `src/plugin-install.ts` | The Claude Code plugin, the folder it shares with the engine, and installing it |
| `deepseek-plugin/`, `src/dsh-plugin-install.ts` | The DeepSeek Harness plugin, and its row in `cordis.patch.yml` |
| `antigravity-sidecar/`, `src/antigravity-*.ts` | The Antigravity helper, the folder it shares with the engine, and installing it |
| `src/messaging/` | Agent messaging: who is calling, grants, projects, exchanges and delivery. `integrations/` says what each agent can do |
| `src/relay/`, `src/relay-install.ts`, `src/grok-install.ts` | The MCP relay agents call, and adding it to each client |
| `src/knowledge/` | Shared Memory and project evidence |
| `src/working-*.ts`, `src/workstreams.ts` | Tasks, claims, offers, reviews and guidelines; the owner's workstreams |
| `src/operations.ts`, `src/operation-registry.ts` | Operations only the owner can start |
| `src/development/` | [Development coordination](docs/development-coordination.md): conflicts between branches, trying finished ones together, and following their checks |
| `src/deployment/` | Which versions ran here, checkpoints, and moving to another version or back with the owner's approval. `run.ts` is its command |
| `src/billing.ts`, `src/billing-meter.ts` | Whether a turn may start under the owner's billing settings, and metering it |
| `src/quotas.ts`, `src/balances.ts` | Plan limits: pacing and keeping readings; balances in the provider's own currency |
| `src/cloud-usage.ts`, `src/cloud-usage-worker.ts` | [Tokens of agents that run on a provider's computers](docs/cursor-cloud-usage.md), asked of the provider |
| `src/registry/` | What is known about each provider's clients and accounts, for **Settings → Diagnostics** |
| `src/client-compatibility.ts`, `src/client-check.ts` | [Checks of an installed client](docs/client-qualification.md), which start no session |
| `src/native-start.ts`, `src/session-launcher.ts`, `src/native-*.ts` | New sessions in an agent's own client; sessions Agent Connector starts and owns |
| `src/grok-*.ts`, `src/muse-*.ts`, `src/msp-client.ts` | Starting Grok Build; [Muse Code](docs/muse.md) |
| `src/run-plan.ts`, `src/plan-reports.ts` | Run Plan: plans read from the logs, and plans agents publish |
| `src/live.ts` | Running / waiting / idle state (Claude Code's session registry) |
| `src/turn-changes.ts`, `src/workspace-snapshots.ts` | What each turn changed, measured from workspace snapshots |
| `src/open-app.ts` | Opening a session in the agent's own app |
| `src/queries.ts`, `src/stats*.ts`, `src/server.ts`, `src/api-types.ts` | What the page asks of the ledger, statistics, the local server (127.0.0.1 only) and the shapes it sends |
| `src/workbench-auth.ts`, `src/server-file.ts` | Who may call which part of the API; `server.json`, how hooks and plugins find the engine |
| `src/log-once.ts`, `src/log-file.ts` | Logging a repeating failure once; copying the engine's output to `engine.log` |
| `app/` | The Electron app: window, tray, the waiting strip, the global shortcut (`shortcut.mjs`), the window's title bar (`titlebar.mjs`), and finding, starting and stopping the engine (`engine.mjs`) |
| `web/` | The workbench page (React + Vite). `web/src/ui/` holds the [shared components](docs/ui-components.md) |
| `docs/` | The [architecture](docs/architecture.md), which lists the other documents, and the [roadmap](docs/roadmap.md) |
| `experiments/`, `operators/` | Qualification checks with their recorded evidence, and one approved one-time operator |

## Status

Stages 1–7 are complete. Stage 7's messaging infrastructure shipped in 0.4.2. Version 0.5.0 added messaging
between Claude Code and Codex, exchange controls, session hierarchy and Messaging settings
([release notes](https://github.com/nightwindtilldawn/agent-connector/releases/tag/v0.5.0)). The latest release,
0.5.1, added owner-only project enrollment and knowledge curation, reply collection during an active turn, the
native Run Plan in the session inspector, and currency-aware balances with quota rings
([release notes](https://github.com/nightwindtilldawn/agent-connector/releases/tag/v0.5.1)).
The stages, what each depends on and what comes
after (Stage 8 shared memory and Dreaming, Stage 9 AI Coop) are in [docs/roadmap.md](docs/roadmap.md); the
architecture they build is in [docs/architecture.md](docs/architecture.md); what changed in each version is in
[CHANGELOG.md](CHANGELOG.md).

### Grok CLI identity relay

The engine supervises an opt-in HTTPS MCP relay on 127.0.0.1:4322. It gives Grok CLI
`whoami`, `list_sessions`, `send_message`, `publish_plan`, the [task tools](docs/working-state-claiming.md) and `get_guidelines`.
Set `AGENT_CONNECTOR_GROK_TLS_CERT` and `AGENT_CONNECTOR_GROK_TLS_KEY` on the engine and installer to
the PEM certificate chain and protected private key. The certificate must cover IP 127.0.0.1. The Grok
process must trust its issuer. For a private issuer, start Grok with `GROK_EXTRA_CA_BUNDLE` pointing
to the CA certificate. Protect the CA private key separately. The installation bearer authenticates the
client to the relay. The Grok session header provides routing evidence.

Use the same data directory and `AGENT_CONNECTOR_RELAY_PORT` for the engine and installer. Run
`npm run grok:relay -- install` before opening a fresh Grok TUI. For an alternative installation set
`AGENT_CONNECTOR_GROK_EXE` on the engine to the trusted executable's absolute path. A visible session
can call `whoami` after the engine checks its runtime evidence and grants access. Once messaging is enabled, it can send a one-way message to an eligible recipient under the project's usual policy.
[Grok CLI integration and sender qualification](docs/grok-cli-integration.md)

Use `npm run grok:relay -- status` to inspect installation. `rotate` replaces the installation bearer,
`revoke-credential` discards it, and `remove` also removes the managed configuration. A subsequent
install can provision a fresh credential. Integration and session authorization are managed separately by
the authenticated M2 workbench access controls. Explicit access revocation ends live grants and persists
through credential changes, reinstall and restart. Only the workbench restore action lifts it.
