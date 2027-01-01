# Private API conversations on Windows

This is the supervised desktop implementation of #202. Native sessions, existing subscription logins and the offline simulators stay separate. This change does not enable unattended spending, Team access or project access.

## Entry points and consent

- In **Settings → Integrations**, choose an agent and open **API spending**. **Manage** and **Spending controls → API budgets** lead to that same provider dashboard. **Edit limits** opens a private dialog over Settings. Use **Connection → API key** for the separate key editor. Saving a dedicated inference key and limits does not send it to the provider. Windows protects the inference key for the signed-in user. Remove keeps the limits. Replacing a key starts a separate conversation history.
- In Workbench **New session**, choose **GPT · API** or **Claude Agent · API**. The private desktop window opens the same account setup if needed. A paired browser cannot read the credentials, invoke a worker or start paid prompts. The desktop window holds the selected account revision. A changed revision invalidates the session.
- Save positive monthly and per-prompt limits to allow a conversation. Two zeros close the budget. A 99% stop on a $1 monthly budget stops at $0.99. The per-prompt limit covers the entire exchange. An unverified reservation continues to count against capacity across restarts.
- GPT offers versioned model choices. Claude Agent uses Sonnet 4.6. Opening Claude chat checks model access. Each paid prompt or continuation requires a fresh native confirmation, with Cancel selected by default. The two-minute confirmation includes the target, prior context count, output bound and maximum hold. The SDK uses a temporary local profile and only a loopback credential. The gateway builds the upstream request.
- Claude can ask for one read or edit of a private notes.txt scratchpad kept with this account revision. Allowing sends the result in a metered follow-up. A denied operation can still produce a second request with a denial result. No arbitrary project files or shell tools are available. Cancelling cannot undo an applied edit or a request already delivered.
- Conversation history and receipts stay in the local desktop profile. Only suitable measured exchanges become context. Reopen the same account and scope to resume. A lost acknowledgement never triggers an automatic resend. Local transcripts are not encrypted by the inference-key protection mechanism.

## Estimates, holds and reports

Measured usage is priced with the recorded tariff. A complete exchange can settle provisionally. The UI separates estimates, provider totals and amounts on hold. A measured tool call can appear while its parent reservation remains open. Missing, contradictory or uncertain usage stays reserved. Provider reporting never authorizes a resend or lifts an owner pause.

For optional reporting enter a dedicated OpenAI project or Anthropic workspace ID and the matching Admin key when opening chat. Use an isolated scope from the first prompt. The reporting key stays in memory for the window. Re-enter it on reopening. Changing the scope clears the pending reporting key. Replacing or removing the inference key clears both fields. The app checks aggregate costs on connection and every five hours **while the chat window is open**, for closed UTC days on OpenAI and closed hours on Anthropic. No background service polls after close. Without a reporting key the budget uses buffered local estimates. An unavailable report does not mean zero cost. A gross cost does not establish payment or credit allocation.

The default comparison tolerance is the greater of 5% and $0.50. Minor discrepancies are recorded automatically. Large discrepancies pause spending. Tolerance does not increase the budget. Only completed, unreported estimates carry the 20% buffer. The ledger adds them together before rounding up to cents. A $1 estimate counts as $1.20 until a matching complete report replaces it, for example with $0.97. The comparison uses the original $1. Later prompts keep their own buffer. A report delayed by a day or two leaves the hold in place. Time alone never proves a charge was zero. When both amounts round to zero, the ledger keeps the fractional estimate without the buffer until the next report. Provider charges can exceed the estimate and the monitored budget.

## Spending in Settings

**Usage → API spending** and **Integrations → Agent → API spending** share one desktop snapshot. Shortcuts follow Integrations. Other API connections remain accessible in Usage, including routes with setup only. All providers with a readable supervised ledger contribute to the total, even with their shortcuts hidden. A removed key leaves the recorded amounts visible. Refresh reads local records only.

The Windows main frame can read saved-key status, limits and numeric summaries through the private worker. It cannot read keys, identifying account fields, revisions, messages or session IDs. The worker opens existing files read-only. Missing or inaccessible records do not imply a zero balance. The limits dialog uses an isolated, transparent desktop child window over the workbench with the same revision check as account setup.

Monthly use includes unsettled reservations, charges and the ledger's buffered or reconciled amount. The daily chart groups local estimates by the UTC day a prompt opened. View data distinguishes days without a record. Recent activity shows up to 30 prompts. A period report cannot determine an individual prompt's final price. Included and paid totals require a complete, undisputed allocation for that dimension. A reported cost alone establishes neither.

## Ledger upgrade and checks

Schema 54 follows Team 51, development coordination 52 and Team coordination 53. The opener recognizes the exact billing-only pilot 51 and the earlier billing draft 53 by their full schemas, including known optional conversation tables. The conversion rechecks it under the writer lock, applies missing Team and development migrations, verifies the resulting schema and integrity, and advances the version in the same transaction. Unrecognized layouts stay subject to the foreign-schema refusal. The Claude desktop worker shares the former trial ledger and lock. Old uncertain holds stay in place and may prevent a new send. A new key does not clear them.

Offline qualification commands from a prepared Windows checkout

- `npm run build:web`
- `node experiments/api-route-offline/setup-desktop.mjs <electron.exe>` runs the private editor and real SDK with temporary profiles, synthetic keys and local responses. Evidence goes to `dist/api-setup-check`.
- `node experiments/ui-components/capture.mjs --agents-only --label after --out dist/evidence/after --electron <electron.exe>` covers the existing integrations. Set `UI_PREVIEW_API=1` for a separate pass with the two mock Windows account entry points. Set UI_SPENDING=1 instead to exercise spending in both themes with synthetic ledger summaries.
- `npm run test:design` and `npm run check` cover the shared UI and repository regressions.

These checks grant no live authority. The [offline previews](api-preview.md) and [earlier single-purpose trial](claude-agent-supervised.md) are distinct from this Workbench flow.
