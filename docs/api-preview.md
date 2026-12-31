# Four-provider desktop preview

For supervised GPT and Claude use the [private API conversation guide](api-workbench.md). For local previews open Settings → Spending controls → API budgets. Pick OpenAI, DeepSeek, Grok or Gemini, then **Open offline chat**. No key is needed. A new unconfigured profile uses a simulated $1 month, $0.25 prompt and 99% stop. Configured limits are copied on opening. Saving a key never enables billing. Close the window to return to settings.

Try a message, follow up, switch models, then select the original conversation. A model change creates a conversation. Sessions share one provider budget, including after restart. Removing a key preserves the saved limits, including zero. Older profiles without a record of their initial settings keep their existing limits. Text and simulated accounting stay on the local Windows account in a private provider directory under AgentConnector-Offline-Preview-v1. This is separate from the setup vault, Claude trial and main database. Use test content. A single process holds the writer lock.

## What runs

The private worker builds the provider request and hands it to an in-process simulator. It has no hosted transport. The simulator echoes part of the message, generates synthetic usage and writes separate invoice records. The gateway consumes a final text response. It meters cached and uncached input, visible output and any reasoning charged as output. Requests use a conservative byte allowance and up to 8,192 output tokens. The preview supports text, follow-ups, continuation after truncation and cancellation. It has no tools, live stream or external project access.

One durable reservation precedes dispatch. Revisions reject duplicate actions. A completed measurement settles provisionally. Missing or inconsistent evidence after dispatch keeps the hold across restart. A hold reduces available budget without increasing measured cost. Only completed or measured partial replies become context. Recovery never sends messages.

## Sources and limits

Standard text list prices in USD per million tokens, first revision. Create a new tariff when rates change. Unknown models fail closed.

| Model | Input | Cached input | Output |
| --- | ---: | ---: | ---: |
| [GPT-5.4 mini](https://developers.openai.com/api/docs/models/gpt-5.4-mini) | 0.75 | 0.075 | 4.50 |
| [GPT-5.4 nano](https://developers.openai.com/api/docs/models/gpt-5.4-nano) | 0.20 | 0.02 | 1.25 |
| [DeepSeek Flash](https://api-docs.deepseek.com/quick_start/pricing/) | 0.30 | 0.006 | 1.20 |
| [DeepSeek V4 Pro](https://api-docs.deepseek.com/quick_start/pricing/) | 1.32 | 0.044 | 3.96 |
| [Grok 4.7](https://docs.grok.com/developers/models/grok-4.7) | 2 | 0.50 | 6 |
| [Grok 4.3](https://docs.grok.com/developers/models/grok-4.3) | 1.25 | 0.20 | 2.50 |
| [Gemini 3.5 Flash-Lite](https://ai.google.dev/gemini-api/docs/pricing#gemini-3.5-flash-lite) | 0.30 | 0.03 | 2.50 |
| [Gemini 3.1 Flash-Lite](https://ai.google.dev/gemini-api/docs/pricing#gemini-3.1-flash-lite) | 0.25 | 0.025 | 1.50 |

DeepSeek estimates use peak rates. The preview checks scoped monthly reports on open, after turns and periodically while open. Reports include complete UTC day buckets through an exclusive cutoff, including a final partial day when covered. Totals round once to cents. The budget holds 120% of unreported estimates. Complete statements replace the covered amounts. When both totals round to zero, the fractional estimate still counts without its buffer. Minor differences adjust the statement automatically. Differences above the greater of 5% or $0.50 pause new requests. A fresh statement cannot clear an owner pause. No payment allocation is inferred.

| Source | Collector contract for future supervised use |
| --- | --- |
| [OpenAI organization costs](https://platform.openai.com/docs/api-reference/usage/costs) | Dedicated project, grouped by project ID. Require a complete page. |
| [xAI team usage](https://docs.grok.com/developers/rest-api-reference/management/billing) | Dedicated team, sum USD in UTC, one ungrouped series. Reject a limited result. |
| [Gemini Cloud Billing](https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery) | Trusted daily export grouped by project and filtered to the Gemini service. Supply start, end, project, service, currency and gross cost. |
| [DeepSeek balance](https://api-docs.deepseek.com/api/get-user-balance/) | A balance includes grants and top-ups. Require a separate daily gross export with start, end, account, currency and gross_usd. |

The local simulation supplies all four sources. No live cost query, account change, credit deduction or automatic retry is part of this preview.

## Separate supervised GPT route

The stream reader accepts an omitted or zero `input_tokens_details.cache_write_tokens` in the [completion event](https://developers.openai.com/api/reference/resources/responses/streaming-events). Nonzero or inconsistent fields retain the hold. Failed turns save a local processing stage and available HTTP status in the notice. Diagnostics omit keys, message content and server error bodies.

The Windows maintenance tool `operators/reconcile-gpt.mjs` handles only the legacy first-turn failure on an isolated, unscoped GPT-5.4 mini profile. It has no app or network entry point. Close the chat first. Only use it with owner approval and an isolated dashboard reading matching the month, exactly one request, the saved conversation, total tokens and displayed USD cents. An aggregate from a shared account is insufficient.

Run with `--inspect YYYY-MM 1 TOTAL_TOKENS DISPLAYED_CENTS` and compare the result to the evidence. To commit an authorized correction, use `--apply` with the same values and the inspected binding as the final argument. The tool locks the profile, verifies the binding again and records a local provisional estimate and audit entry together. It prices the total at the higher output rate, rounds up for budget enforcement and preserves the displayed amount separately. It leaves the input/output split unknown and the provider charge unconfirmed. It cannot retry the prompt, resume spending paused by the owner or reconcile another turn.

If the reporting worker cannot write a conflicting amount, it retries on the next poll and on close. If the worker exits without a clean reporting shutdown, the next launch conservatively pauses potentially affected statements before allowing any project to spend.

The monthly budget includes all GPT projects and keys in this profile. History and displayed estimates stay scoped to the selected account. A conflicting total for the same reporting period pauses new spending across projects and restarts. Repeating either total cannot clear it. Resolution requires later coverage or a trusted correction. A fully closed month may need manual investigation.

In the Windows desktop app, choose OpenAI and save an inference key with positive monthly and per-prompt limits. **Open GPT chat** uses a separate local ledger and history. **Open offline chat** remains available for simulation. The supervised route is implemented for owner qualification. Hosted behavior has not been verified.

Choose a GPT model and enter your message. A native confirmation defaults to Cancel. It covers one request, the specific model, how much context will be sent, the maximum output, estimated cost ceiling, maximum hold and monthly stop. Confirmation expires after two minutes. After approval, the worker checks model access before reserving funds. Only a successful lookup and a committed reservation allow the worker to send text to OpenAI. A new key starts a separate history. Pauses and unresolved holds apply across keys.

The [Responses API](https://developers.openai.com/api/docs/guides/streaming-responses) request disables storage, has no tools and includes recent whole exchanges. Intermediate text is provisional. A lost or inconsistent final receipt keeps the hold and prevents new spending. This monitored budget cannot guarantee the provider charge. Transcripts reside in the owner-only AgentConnector-GPT-Supervised profile. Use test content for qualification.

GPT allows 30 seconds from dispatch for the first valid response start, then 30 seconds between signs of progress. Only the validated start and nonempty text deltas reset that timer. Keepalives do not. The writer must accept settlement within 115 seconds of starting model lookup. If it does and the transaction commits successfully, a slow disk flush cannot turn the answer into a timeout. The app still checks access before saving the answer.

Billing continues checking authorization, pauses and spending limits during silence. Progress cannot refresh usage or release money. A timeout after dispatch keeps the reservation and any partial text, even if the connection returned HTTP 200. No automatic retry occurs.

The budget uses the versioned token estimate as soon as a complete reply settles. Any two of the final input, output and total counts determine the third. Missing cache evidence earns no discount. Missing detail counts stay unknown. Contradictory usage, unknown rates or an interrupted stream keep the reservation. The provider comparison never retries a message or clears an unresolved hold.

For automatic reports, enter a dedicated project ID and a separate Admin API key before opening GPT chat. Opening with both authorizes reading [project costs](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs) immediately and every **five hours** while open. The Admin key stays in memory for that window. The worker supplies the [project header](https://developers.openai.com/api/reference/overview) on model and inference requests. Reports cover closed UTC days in this month and the preceding month. Today's usage can remain estimated through several checks. Use the same project from the first message onward and keep other activity out of it. An unscoped message cannot be reconciled against a different project's total. Without reporting, the budget uses local estimates.

DeepSeek, Grok and Gemini remain offline. The desktop check replaces both the remote service and the confirmation dialog with test doubles, uses a synthetic Windows key and writes to a disposable rehearsal profile.
