# Claude Agent desktop qualification

This is an offline Windows x64 preview of [#202](https://github.com/nightwindtilldawn/agent-connector/pull/202).
It runs the real Claude Agent SDK client with editable conversations or fixed samples. The replies and workspace
statements are generated locally. A preview cannot grant hosted access or enable spending.

## Persistent conversations

Older offline preview profiles with cost statements but no recorded reporting scope cannot be opened by this preview. Keep the original profile intact and use a fresh disposable profile for testing. The supervised trial uses a separate ledger.

If reporting stops without a clean shutdown, the next session hides the previous credit and payment breakdown until a newer statement or correction arrives. The gross report, budget and holds stay intact.

Build the Workbench with `npm run build:web` after installing dependencies. In the runtime worktree run

```powershell
node experiments/api-route-offline/desktop.mjs --conversations --electron ../../node_modules/electron/dist/electron.exe
```

Type a prompt, then send a follow-up. The simulator echoes recent context. Use **New conversation** and the conversation selector to switch topics. Close and reopen the same command to recover the active transcript. The host saves plain text and billing state under `dist/claude-conversations` in this checkout. Use synthetic content only. This development directory may be removed by a clean build. The SDK gets a fresh profile for each turn. The gateway supplies recent measured history from the selected conversation, shortening it for the available allowance.

- **Formatted answer** exercises tables, code and a bounded subset of TeX in math fences.
- **Long reply** simulates an output limit. **Continue** starts a separately metered turn. The gateway permits up to 8,192 output tokens per call and reduces the limit to fit the available budget.
- **Read notes.txt** and **Edit notes.txt** exercise a real file inside the isolated workspace. The edit example replaces the original sentence once. The desktop grants one decision per operation for 60 seconds. A turn can have one tool call and one metered result. The SDK never receives the project directory.
- Open **Project & budget** or **Settings → Agents → Claude Agent**. A $1 simulated monthly budget has a 99-cent stop. A turn reserves up to 49 cents for two possible requests. Only the measured token cost enters the estimate. The mock provider assigns its first four cents to included credits for testing. This split is independent of the budget. Real analytics report costs before credits. The separate usage and cost readers require a reporting credential and authorized transport, neither of which is connected to live data in this preview.
- Cancel while a file decision is open. Once the gateway closes, the measured request settles without a follow-up. The gateway checks that an edit and its acknowledgment fit before asking permission. A tool result can displace older message pairs. The local transcript stays intact.
- Try **Slow reply** last. Cancellation after dispatch with missing usage leaves a durable hold and blocks another send, including after restart. The app never resubmits a turn or repeats an approved edit on recovery.

For disposable checks, run `node experiments/api-route-offline/check-conversations.mjs` and the desktop command with `--check`. Both use temporary profiles. The desktop check writes screenshots under `dist/claude-offline`. The private test host uses a separate database from the supervised trial and production. Only the dedicated desktop owner session can access the preview route.

For a dedicated workspace, the cost reader requests its cumulative monthly total. For a shared workspace, configure the public API key ID and model filter together, using a key dedicated to that agent. Each account retains its reporting scope across restarts. Changing these filters requires a separate account. A missing or mismatched group is never treated as zero. The [Analytics API](https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api) requires separate reporting access. A cost statement alone cannot establish the available promotional balance or payment source. Conflicting credit allocations stay unknown until a new statement or correction arrives.

## Fixed sample mode

Use Node 24 or newer in the runtime worktree. For a new checkout, install with
`npm ci` and build with `npm run build:web`. No Anthropic login, project, API key or account setup is needed.

```powershell
node experiments/api-route-offline/desktop.mjs
```

For a long nested Windows checkout, pass `--electron` with the trusted project
Electron executable in the shorter root checkout. In the current runtime worktree use

```powershell
node experiments/api-route-offline/desktop.mjs --electron ../../node_modules/electron/dist/electron.exe
```

1. Send the greeting. Watch the text arrive in pieces.
2. Choose the sample tool and send it. **Allow once** previews fictional text. **Deny** returns a denial to the client. Both use a metered follow-up. The decision expires after one minute.
3. Close the conversation dialog and reopen it under **New session → Open Claude Agent · Offline**. Send the follow-up. Earlier messages are carried into the new SDK process. A tool decision cannot be reused.
4. Check **Settings → Agents → Claude Agent**. Compare the metered estimate, the sample report and the reservation. Pause spending here or in the conversation. Re-enabling an account cannot resume an owner pause.
5. Try the slow response last. Stop it after the first word. An incomplete stream keeps the reservation and stops new prompts. Closing the preview window destroys its disposable ledger and isolated session. Starting another preview creates a new fixture. Never use a reset to resolve real charges.

## What is actually exercised

- `node experiments/api-route-offline/qualify.ts` runs the real signed client through the authenticated desktop API, using no web build. It checks that paired browsers can neither see nor run it. It exercises stale writes, disabled accounts, allow, deny, native resume, streaming, cancellation, expired permission and a gateway refusal. Expiry uses a shorter deadline in its own disposable run. A refusal uses a two-cent prompt budget. Neither control is selectable from a page.
- `node experiments/api-route-offline/desktop.mjs --check` drives the real Workbench offscreen. Add the same Electron flag if needed. The approval and resumed conversation images are in `dist/claude-offline`.
- `node --test test/claude-runtime.test.ts test/claude-sdk.test.ts test/claude-costs.test.ts test/api-accounts.test.ts test/billing-statements.test.ts` checks the boundaries separately. It uses fake client evidence, loopback, disposable accounts and synthetic reports. On Windows, the storage test exercises CurrentUser DPAPI and an owner-only NTFS directory with fake keys.
- `node experiments/ui-components/capture.mjs --label preview --out dist/cards --claude-only` checks narrow and wide windows, keyboard controls and both themes with fixtures.

The SDK adapter recognizes the `claude-agent-sdk` installation through the [shared compatibility lifecycle](client-qualification.md). A fresh measurement establishes file identity, signer, product and staging integrity. The launcher checks the selection and locks the image again. These checks do not enroll a real account. The disposable host separately registers a synthetic account in its in-memory Capability Registry. The runtime checks its reference and the account lease again before dispatch.

Only one owner-opened conversation is available. No Team, agent messages, hooks, subagents, shell or project tools participate. The client receives an isolated profile, a per-turn loopback URL and a throwaway token. It must report the expected API-key source, model and single preview tool. It never receives either provider key. The SDK restores a completed conversation from the in-memory session store under a fresh temporary directory. An engine restart never retries an interrupted send.

The [listener](../src/api-routes/metered-http.ts) and [account store](../src/api-routes/accounts.ts) are provider-independent. Claude-specific request, stream, SDK and cost handling live in separate adapters. The listener accepts only the authenticated local turn. A provider request is constructed only inside the existing billing writer's committed dispatch callback. The [fixture](../experiments/api-route-offline/provider.ts) consumes the request in process. There is no external model fetch. The Engine compares receipts with committed holds before releasing funds. While no request or dispatch is in flight a current gateway can attest that it is idle. It cannot refresh stale evidence or an outstanding hold.

The [Messages request](https://platform.claude.com/docs/en/api/messages/create) is fixed to global standard service, 128 output tokens, no caching directives and a small request body. The local allowance is three cents per request. The [Sonnet 4.6 standard rates](https://platform.claude.com/docs/en/about-claude/pricing) in `claude-sonnet-4-6-standard-usd-2026-12-27` are $3 per million input tokens and $15 per million output tokens. Each simulated request reports 6,500 input and 33 output tokens, or $0.019995. Four requests estimate $0.07998. The synthetic provider separately reports $0.08. The budget counts $0.08 with nothing reserved after completion. Neither figure is a real charge. The older scripted Settings example retains its separate fictional tariff.

The [workspace reader](../src/api-routes/claude-costs.ts) builds [Claude Analytics](https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api) requests using only the reporting lease. It asks for one workspace total, validates the refresh timestamp and interval, and converts decimal cents once. It revisits the previous month and requires refresh coverage through the last closed UTC hour. Empty, partial, paginated, stale or mixed results never become zero. The preview accelerates reporting to one second with the same amount parser and [aggregate settlement rules](api-funded-routes.md). A corrected discrepancy cannot change an owner rule or bypass the monthly threshold.

## Boundary for a supervised trial

The normal app has no live route. The offline host refuses persistent accounts and ledgers. The Windows vault manages separate inference and reporting keys, including rotation, withdrawal and removal. Protection at rest does not defend against arbitrary software running as the same Windows user. No real key entry is exposed in the preview.

After separate owner approval, the remaining supervised setup is to designate a dedicated workspace and spending limit, enroll its separate keys privately, verify current pricing and destination evidence and bind the reviewed transport and durable ledger for a single prompt. Verify the actual workspace report when it arrives. Network confinement against a hostile same-user process, production persistence, real project access and hosted billing are outside the evidence from this run. No environment variable, successful demo or policy change switches this host to live use.
