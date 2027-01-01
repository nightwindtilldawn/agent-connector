# Claude Agent in the supervised desktop

This Windows development build can send **one paid Sonnet 4.6 greeting**. It does not change the installed app. The [offline build](claude-agent-offline.md) stays separate.

1. Start the prepared **Claude Agent API** launcher. From an ordinary checkout with dependencies and Electron installed, run `npm run app:claude`.
2. Under **Settings → Agents → Claude Agent**, paste the complete [Developer API key](https://platform.claude.com/docs/en/get-api-key) from Claude Console. Keep its original `sk-ant-` prefix and everything after it. Admin keys and sign-in tokens are unsupported. Never put a key in a command, chat, issue, screenshot or project file.
3. **Check and save key** checks access to [the model](https://platform.claude.com/docs/en/api/models/retrieve) over HTTPS. The app saves a verified key using Windows CurrentUser DPAPI in a user-only directory under `%LOCALAPPDATA%\AgentConnector-Claude-Trial\api-accounts`. A local process running as the same Windows user is outside this protection. Reopening the app requires **Check saved key** before use.
4. Choose **Send paid greeting** and review the Windows confirmation. Cancel is the default. Only the fixed text “Say hello in one sentence.” goes to Anthropic as user content. No project files, tool declarations, SDK transcript or system prompt are included. The client uses the local gateway with a disposable token.
5. Compare the estimate with the charge in Anthropic Console. **Remove key** deletes the local inference credential and preserves the ledger. Revoke the key in Anthropic Console if you no longer need it.

## Automatic workspace costs

Use a dedicated workspace and enter its ID in the app before the first send. The private host records that verified scope. A previously unscoped ledger cannot be attributed to a workspace retroactively.

For automatic checks launch `./app/claude-reports.ps1` in Windows PowerShell (add `-Worktree` for the prepared worktree). Enter the same workspace ID and a separate Anthropic Admin key at the masked prompt. The host keeps that reporting credential in memory for this session. The ordinary launcher continues to work with local estimates only.

The host checks [workspace costs](https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api) on connection and every **five hours** while the window is open. It requests cumulative gross costs through the last closed UTC hour and revisits the previous month. Only complete, refreshed totals for that workspace can adjust the ledger. A delayed report, an interrupted prompt or missing token usage cannot release a reservation. While a report is pending, the budget counts the standard-rate estimate plus 20%. A matching statement replaces the covered amount automatically. If both totals round to zero, the fractional estimate still counts without its buffer. Credits and the amount paid are separate from gross costs. Significant discrepancies pause new spending under the [shared tolerance policy](api-funded-routes.md). Closing the window stops checks. Reopening with reporting enabled catches up without sending a prompt.

## Spending and recovery

For a key scoped to one workspace, leave **Workspace ID** blank. For an organization key, copy the `wrkspc_` ID from **Claude Console → Workspaces** for the intended workspace. The app sends [Anthropic’s workspace header](https://platform.claude.com/docs/en/manage-claude/api-keys#select-a-workspace) on both the model check and the confirmed greeting. It keeps the ID only for that session. Verify the workspace in the confirmation dialog.

If a check fails, the app shows a local explanation with the HTTP status when available. It never displays Anthropic’s response body. A rejected replacement leaves the old key encrypted and inactive. Choose **Check saved key** to use it again.

The [Messages API](https://platform.claude.com/docs/en/api/messages/create) request uses standard service, no cache directives and at most 128 output tokens. The estimate uses the [Sonnet 4.6 rates](https://platform.claude.com/docs/en/about-claude/pricing) of $3 per million input tokens and $15 per million output tokens. The trial reserves four cents against a five-cent monthly budget with an 80% stop. One committed request hold permits up to three cents of estimated usage. Anthropic determines actual charges.

The app does not retry a paid request. A pending or used hold prevents another send even after restart or key replacement. If delivery or usage is uncertain, leave the ledger in place and inspect the provider account. A completed stream may release the reservation using measured tokens. Only the estimate is displayed until the provider confirms the charge separately. The conversation itself is temporary.

The desktop key field uses an isolated Electron bridge. Paired browsers and the HTTP server have no access to the account store or live actions. The dedicated ledger, exclusive process lock and encrypted vault are separate from the installed app. The regular desktop, Team and native launchers do not gain this capability.
