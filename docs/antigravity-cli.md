# Antigravity CLI sessions

Agent Connector opens Antigravity through `agy acp`, the CLI's Agent Client Protocol server. This is the
connection for new work: conversations, coding, collaboration and Team sessions. Antigravity Desktop stays
connected for its existing history, which is read-only. See [Antigravity Desktop](antigravity-desktop.md).

Use [Settings → Integrations](agent-settings.md) for the guided workflow. The commands below remain available for manual qualification. A successful reply alone never verifies command permissions.

## What a session does

| Session type | You | Other agents | Reads in the workspace | Edits | Commands |
| --- | --- | --- | --- | --- | --- |
| Owner conversation | Messages, Stop | No | Yes | No | No |
| Coding | Messages, Stop, cards | No | Yes | A card for each | A card for each |
| Collaboration | Messages, Stop, cards | Messages and replies through Agent Connector | Yes | No | No |
| Team | Messages, Stop, cards | Approved messages and role-scoped Team tools | Yes | A card for each | A card for each |

- **Messages wait their turn.** The client treats a prompt sent during a turn as steering for that turn. Connector
  never sends one. A message from you or a peer waits in Connector and starts the next turn. Up to eight wait.
- **Stop** cancels the running turn and drops the waiting messages. A turn that does not end within ten seconds
  closes the session.
- **A message is sent once.** A failed prompt is not sent again. The client itself retries failed model requests,
  which Connector can neither see nor switch off.
- **Every approval is for one action.** Connector never picks the client's "always allow". A request that changes or
  ends while its card waits is declined. A finished action that differs from the allowed one closes the session.
  A deletion or a move lists every file it names, and is declined when it names none.
  A text change that comes with a command, or that names a file whose change is not shown, is declined.
- **An Agent Connector call goes out only as approved.** Connector compares the tool and its arguments with the card
  just before it runs them. Any other call is refused, and so is a repeat.
- **Ordinary reads** inside the workspace need no card. Other reads the client asks for are declined, for example
  outside the workspace, hidden files and files with names that suggest secrets. A read that also carries a command
  is declined as well.
  In a collaboration session a peer's message can lead to such a read.
- **A name suggests a secret** when it or a folder above it has a word such as `token`, `key` or `credentials`.
  Two kinds of file are excused: style sheets of design tokens, such as `tokens.css` or `tokens/colors.css`, and programs
  whose own name says what they do with secrets, such as `token-cache.ts` or `session-key.test.ts`. `api-key.ts` and
  `secrets.py` stay out, because they may hold one. So does every file in a folder such as `credentials` or `secrets`.
- **A later report may word an allowed read differently.** It has to name the same file and no other path, not even its
  folder: as a location or under a usual name such as `path` or `AbsolutePath`, also as a `file:` address. It may add a
  line range. Any other difference closes the session, also when it may be harmless, because Connector then can't tell
  what was done: the same file as `output_file` may mean another use of it. `engine.log` names the fields that differed,
  without their contents. A different path, a command or a change points to another action.
- **A tool that ran without asking** closes the session.

## What a review covers

A release is one exact client file, private profile, workspace, model, account label and expiry of up to 30 days.
Each session type is reviewed on its own. A changed file, setting, hook, MCP server or plugin ends the review.

The client runs with a private home folder and a fixed environment. No API key, endpoint, cloud project or proxy of
your computer reaches it. Its settings ask before every tool (`toolPermission: strict`). Coding adds your `PATH`, so
that approved commands find your tools.

The launch uses a copy that is removed afterwards. Google documents no switch for the client's background updater, so
Connector checks the running copy before every effect and closes the session when it was replaced.

## What Connector cannot do

- **It cannot tell which Google account pays.** Windows keeps one Antigravity CLI sign-in for your Windows account.
  Connector does not read it and does not notice a change. The account label is your statement.
- **It is not a sandbox.** The client runs as your Windows user. A command you approve can do anything you can.
- **It reports no token or cost figures** for these sessions. The meaning of the client's totals is unverified.

## Live qualification

Everything here needs you at the window. Run it from the checkout Agent Connector runs from. Each step names the next.

1. **Install the client.** In PowerShell: `irm https://antigravity.google/cli/install.ps1 | iex`
2. **Check it.** `node experiments/antigravity-acp/agy-setup.mjs client` checks Google's signature and keeps a private copy.
3. **Sign in.** `node experiments/antigravity-acp/agy-setup.mjs login`. Use the Google account that should pay.
4. **List the models.** `node experiments/antigravity-acp/agy-setup.mjs models`. No prompt is sent.
5. **First exchange.** `node experiments/antigravity-acp/agy-setup.mjs exchange`. One prompt, which can be charged. You
   type `send` first. The expected answer is `AC_AGY_OK_01`.
6. **Permission check.** `node experiments/antigravity-acp/agy-setup.mjs exchange tools`. One more prompt that asks for a
   new file and a command. Both are declined. It passes only when Connector recognizes both requests. Coding and
   collaboration need it.
7. **Review.** Quit Agent Connector from its tray icon, then `node experiments/antigravity-acp/agy-setup.mjs review`. You
   decide for each session type. `review owner` is enough for conversations alone.
8. **Select the release first.** Start Agent Connector. In **Settings → Integrations → Antigravity**, find **Antigravity CLI** and select the reviewed release and session type. This makes its billing option available.
9. **Review charges and start.** In **Settings → Usage & Billing**, review the **Antigravity CLI** row. If you accept the costs, save the **Provider Managed** override. Return to **Agents** to trust and start this session. The Desktop history row cannot authorize CLI sessions.

The records of steps 5 and 6 hold field names and types, not text. They settle what the documentation leaves open:

- the publisher name on the installed client
- the form of a command request
- whether a new file and an edit use the same form

The form of an Agent Connector call shows only in the first collaboration session. If it differs from what Connector
expects, the request is declined. A call that does not match an approved request is refused, so nothing reaches the peer.

## Where things are

| | |
| --- | --- |
| `%LOCALAPPDATA%\AgentConnector\AntigravitySessions` | Private client copy, home folder, workspace, exchange records and reviews |
| `src/antigravity-cli.ts`, `src/antigravity-cli-policy.ts` | The client's folders, settings, environment and review binding |
| `src/messaging/integrations/acp-session.ts`, `acp-tools.ts` | The session, for any client that speaks the standard protocol |
| `src/native-process.ts`, `src/native-releases.ts`, `src/native-session.ts` | Launch, releases and launcher, shared with Grok Build |
| `test/antigravity-cli.test.ts`, `test/antigravity-setup.test.ts`, `test/acp-session.test.ts` | Offline checks |
