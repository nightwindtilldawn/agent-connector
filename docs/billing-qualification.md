# Provider billing and compatibility qualification

December 12, 2026 · four-mode billing, built on PR #133 (`ca8de81`) and merged the same day as PR #142 (`df74f55`). See the [upgrade and owner decisions](subscription-only.md) superseding #130. The implementation below does not authorize a paid provider trial, change an account setting or grant any experiment permission.

Billing migration 23 follows designations, guidelines and reports. The earlier private billing prototype used schema number 20 for a different table set. Keep its disposable ledgers separate from working-state ledgers. No production migration was run.

## Subscription-only independent reviews

For an otherwise authorized review, check the exact recipient automatically. Never ask the owner to turn an unknown billing signal into a pass. For a Claude Code plugin session, run `node src/agents/claude-review.ts <session-uuid>` locally. The diagnostic requires a verified recipient with a matching process start time and current installation-specific [status and usage evidence](diagnostic-compatibility.md) before it may inspect a dedicated profile. It rechecks the recipient and executable before each native command. Unverified installations and ambiguous sessions stop before any authenticated client is launched. No Shared Memory build registration is required for these controls. A passed diagnostic cannot authorize review dispatch. The only client requests are authentication status and a usage control. It reports redacted signals and exits 2 when the review cannot run. No flags authorize a prompt.

The plugin session registry does not attest its effective authentication, and the plugin can deliver after admission. The dedicated process uses a restricted environment and fresh controls. Neither a matching display identity, an absent API key field, nor positive quota windows establish paid fallback exclusion for a review. No current Claude adapter can provide the missing execution evidence. Leave the review pending. Do not send through the ordinary Provider Managed queue, start the memory launcher or reuse a previous result.

[The shared dispatch check](../src/review-preflight.ts) is for trusted review adapters. Bind one authorized operation to its source revision, exact profile, account, model, session and login generation. Queue the check itself and invoke it at execution. The adapter must answer the fresh challenge with current, expiring evidence and guarantee included usage across the whole operation. A disconnected quota reader cannot implement that contract. The check revalidates owner authority, independent automated-review and execution qualifications in the Registry, and generation around the asynchronous read, uses the existing billing decision and hands off synchronously once. An uncertain submission consumes the attempt. The positive dispatch path currently has synthetic coverage only.

## Decision

Keep unverified billing blocked by default. The only provider-controlled exception to Connector budgeting is the explicit Provider Managed mode described below. Preserve the existing permissions for inspection, collection and controls. There is no automatic purchase or refill path. A provider can still have its own external auto-reload setting. Connector cannot police an external session.

| Mode | Evidence needed before a turn |
|---|---|
| Subscription Only | The selected connection must prove included usage and exclusion of paid fallback at execution. A prior account snapshot cannot cover a delayed submission or a different login. |
| Monitored Budget | Owner risk acceptance, selected source, funded reservation, operation identity, recent cumulative USD estimates, targeted cancellation and eventual charge reconciliation. No provider ceiling required. A late or unsuccessful stop can exceed both thresholds by an unknown amount. |
| Strict Budget | A guaranteed upper bound for the whole task including retries and fallback, reserved in full. The engine also requires metering, settlement and cancellation for operational safety. |
| Provider Managed | A desktop owner must authorize a supported provider override and accept that charges can occur without a Connector spending limit, monitoring, or automatic cancellation. |

### Owner-controlled provider queues

Subscription Only remains the default. Switching it off selects Strict Budget. Under an individual provider in Settings → Usage & Billing, turn off inheritance, select Provider Managed and acknowledge the risk to authorize that provider's declared native queues across sessions. This cannot be set globally. It covers direct messages, eligible agent sends, held releases, retries, native fallback for pending pull replies, and queued answers for Codex. Session identity, visibility, routing, approvals, project permissions and content retention still apply. An agent can use an authorized route only within those rules. It cannot authorize the route.

The engine checks live policy at admission and logs a provider-controlled decision without attributing a cost. An existing unsettled budget task or breached guarantee prevents the switch. Changing the policy stops new admissions, but previously submitted work may start later and incur charges under the account then in use. Provider spending rules, purchased credits, API billing, paid overage or existing automatic refill may apply. Connector does not purchase credit. The budget ledger excludes provider-controlled execution and external usage. Treat absent cost information as unknown.

### Managed Grok enforcement

Workbench starts a [disposable AppContainer](../experiments/grok-acp/README.md#workbench-isolation-and-billing) without network capabilities or account credentials. The only outbound ACP request is initialization. No native session is created or loaded, and no model or MCP server is selected. The adapter refuses delivery and replies even without a billing wrapper. This enforces zero hosted dispatch for this launcher in every mode, including at startup. It gives no account-wide guarantee and does not change external CLI or Bot use.

### Hosted Grok decision

The [offline Trusted Local candidate](../experiments/grok-acp/authenticated-offline.md) exercises Provider Managed for desktop-owner startup and messages. An explicit override delegates the risk of additional charges. Neither a guaranteed zero overage nor a final receipt is required in that mode. Subscription Only retains its own funding and settlement checks. The [installed route](../experiments/grok-acp/supervised-native.md) starts disabled. Selecting an exact qualified release exposes the desktop controls without granting trust or authorizing startup. Ordinary CLI, Bot and AppContainer gain no authority. The old supervised switch stays blocked. Hosted testing requires independent review, a verified Windows access decision and separate owner authorization.

No current paid connection passed either budget mode. A model's public token price, a shared balance change or a successful stop cannot establish the final amount billed for a specific task. Verified local inference with no remote fallback remains a distinct path under the existing budget modes. No native queue here proves local-only execution.

## Evidence by connection

| Connection | What can be observed and stopped | Qualification gap |
|---|---|---|
| Codex desktop queue | The [app-server protocol](https://learn.chatgpt.com/docs/app-server) provides account windows and optional credits. The installed client accepted a queued submission while a different turn was active. The acknowledgement contained a submission ID and client message ID, without a turn ID. Deleting that pending item succeeded. A persistent subscriber on the isolated server linked a different submission to an auto-started turn via the user item's `clientId`, thread and turn identifiers. Directly owned turns emitted token usage and an interrupted terminal state. | The short-lived queue client does not own subsequent execution. It cannot map the acknowledgement to a uniquely controlled billed task. [Available credits can be consumed automatically](https://help.openai.com/en/articles/12642688-using-credits-for-flexible-usage-in-chatgpt-personal-plans). Neither a zero wallet snapshot nor disabling reload locks the future route. No task-specific final charge or strict ceiling was established. |
| Claude Code plugin | The local plugin submits after the current turn. Its stop command acts on the active session turn. The usage control returns account windows and, when supplied, the extra-usage setting. [Usage credits](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans) are account-level. | The account of a reader may differ from that of a waiting plugin. The setting may also change before delivery. Stopping an unrelated active turn would be unsafe. No attributable final charge, guaranteed bound or targeted queue cancellation was established. |
| Dedicated Claude Code process | [Print-mode budget](https://code.claude.com/docs/en/cli-reference) and [cost tracking](https://code.claude.com/docs/en/agent-sdk/cost-tracking) provide estimates. A dedicated stream supports [interrupt](https://code.claude.com/docs/en/agent-sdk/typescript). The real client crossed the configured estimate in the fixture below. | A possible monitoring component. Needs fresh intermediate readings, task continuity, source binding and a final charge independent of client estimates. The current memory launcher requires proof before bootstrap and the subsequent owner turn. An account read outside the launcher cannot supply it. |
| Grok Build ACP | Pinned 2.0.15, managed lifecycle, local scripted model exchange and cancellation. | AppContainer remains offline. The separately selected Trusted Local route supports Provider Managed only. The authenticated profile lacks sufficient proof for Subscription Only. |
| DeepSeek Harness | The current channel leaves a prompt for the harness. [Balances](https://api-docs.deepseek.com/api/get-user-balance/) cover the account. The [direct API](https://api-docs.deepseek.com/api/create-chat-completion/) can return token usage. | A harness submission supplies no verified payment route, per-task charge, guaranteed maximum or targeted stop. Direct API features cannot be assumed on this channel. |
| Antigravity Desktop | The sidecar reads quota windows. A successful submission command cannot confirm delivery. [Google documents AI credit overage settings](https://antigravity.google/docs/plans/). | No live reply authorization or agent delivery. The [scripted owner exchange](antigravity-desktop.md) cannot verify the live overage setting, settlement, spending ceiling or targeted stop. |

Codex and Claude adapters pass only a dated account signal to the billing page, alongside existing plan windows. Account errors and invalid dates suppress the signal. Cached windows may appear without a signal. These display values never enter the billing proof or meter. Provider capability declarations and the existing engine guard drive admission. A missing verifier rules out native delivery even before a first-contact prompt or exchange reservation. A verifier still has to pass the live checks at dispatch.

## Compatibility against production

| Operation | Effect and disposition in the candidate |
|---|---|
| List sessions, display transcripts and request cards, read quotas, inspect delivery status and logs | Read-only with respect to inference. Discovery marks unsupported native recipients unavailable. A session may be connected and still be unable to start a billed turn. |
| Check in, publish a plan, update a task, stop, dismiss, purge, revoke trust | Control or local state change. No new model prompt. Existing authorization checks apply. |
| Answer a live permission hook, Claude question or plan, resolve a tool permission, return a memory tool result | May allow an existing externally controlled or already admitted turn to continue and incur charges. Connector does not start another turn. Existing scope and permission checks remain. |
| Agent message, ordinary native reply, owner composer, held release, Send again, native pull fallback | Can start another model turn even if the target is busy, already open or configured not to wake. Only Codex and Claude Code declare Provider Managed queue support. Otherwise the queues remain blocked. Standard blocked sends no longer invite approvals. The reply area shows the billing reason instead of an unusable composer. A previously held message is checked again on release. Previously submitted external work cannot be recalled. |
| Request requiring a reply | A required native return path known to be blocked is refused. An explicit pull request can go to an eligible destination. The initial dispatch must qualify independently. |
| Collect an explicit pull reply | Journal handover in the original session. The recipient does not start a new model turn. When native fallback is unsupported, the reply stays collectible after idle, subject to existing checks, purge and content retention. It never becomes a general inbox. No automatic conversion of native sends to pull. |
| Answer a Codex question from the log | The answer queues a new prompt. A Codex Provider Managed override admits the same queue. Without permission the card explains the refusal and leaves Skip available. A live permission-hook decision is separate. |
| Workbench Claude memory task | Starts bootstrap and owner inference. Remains disabled before either turn. Setup, inspection and withdrawal of trust remain available. Codex qualification launchers stay outside the workbench. |
| Managed Grok | Hosted delivery and replies disabled. The former supervised prepaid workflow stays unavailable. |

**Owner decision before any rollout.** Keep the current production build until the owner accepts the remaining losses and the replacement connections have passed runtime acceptance. The desktop preflight offers deferral before any billing migration. No new manual delivery channel is introduced.

## Reproduce without spending

Use a trusted Windows installation and the repository's Node version. The optional fixture below launches actual clients with disposable profiles, synthetic keys, no external model address, disabled tools and a loopback-only responder. No user prompt, subscription profile or project files are supplied. The provider turn responses are scripted. The normal regression suite does not invoke this fixture.

```powershell
$env:AC_CODEX = (Get-Command codex.exe).Source
$env:AC_CLAUDE = (Get-Command claude.exe).Source
node experiments/billing-qualification/loopback.mjs
```

Observed on Codex CLI 0.177.1 and Claude Code 2.1.346. In separate read-only native checks, both ordinary account readers returned dated quota windows and recognized account signals. No account IDs, balances or credentials are recorded here.

- Codex linked a queued message to its later user item, then reported the scripted 15 tokens against that thread and turn. During a second request the fixture submitted and deleted a pending message, then interrupted the running turn by ID. The local connection closed.
- Claude Code reported `error_max_budget_usd` and an estimated $0.03015 for a $0.01 threshold with synthetic token counts. A second process acknowledged an interrupt and disconnected. This is one client observation, with no actual charge or implied overshoot bound.
- The engine's synthetic meter tests separately cover concurrent reservations, lost telemetry, failed cancellation, restart and reconciliation. No hosted provider verified final settlement, restart recovery or a guaranteed ceiling. No live paid work was attempted.

Before enabling any paid source, qualify an isolated adapter against genuine provider evidence for admission, monitoring, cancellation, attribution through retries and restart, and final reconciliation. Define recovery from a missing receipt or a breached guarantee without allowing policy edits to erase exposure. Only strict mode needs a provider guarantee. Purchased-credit trials require separate owner authorization. Preserve the frozen R1 checks and obtain independent review of any subsequent integrated revision.
