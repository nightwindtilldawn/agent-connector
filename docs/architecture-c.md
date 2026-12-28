# Settings and Architecture C

This implementation follows the [approved hybrid demo](https://connector-hybrid-preview-h7m4.admirableaudio128.chatgpt.site) at published version 1, source revision `522a57f69b3a65404dbf67bd975039921df8b3ed`. We inspected the source and exercised the interactive version locally in isolation. The comparison captures show its original stylesheet and behavior. Application captures use the Settings components from this branch, with synthetic reads and no provider traffic. Synthetic values illustrate layout and carry no billing or access authority.

## Scope and dependencies

This branch starts at the three Usage workspace commits from [#333](https://github.com/nightwindtilldawn/agent-connector/pull/333) through `46033c97`, on main `832f9be0`. It includes those changes in its diff against main. Coordinate any further changes to #333 before landing either draft. This UI supersedes the standalone presentation of Usage. It keeps the read hooks, chart and source calculations, plan readings, budget overview, Statistics state and suspended draft protection.

Main does not ship the private API setup bridge or the live billing host from #318. The integration includes their optional UI contracts. Without those capabilities the existing simulation and subscription controls remain available. No new ledger, credentials, requests to providers, spending authority or background job is installed here. This change leaves the separate API implementation and the retained trial ledger untouched.

## Navigation

The Workbench opens the requested section and can pass a provider from a session. One rail links Workbench, Integrations, Usage, Access, Knowledge, Diagnostics and Settings. On wide windows the provider row sits above the banner. A picker replaces it as available panel space falls, earlier when extra clients are present. The summary follows configuration on narrow screens. The rail becomes a Navigation dialog. Ctrl K opens the local directory. It matches labels and aliases only, never session content, credentials or account readings.

View usage, Access rules and Diagnostics carry the selected integration. Selecting a top-level Usage or Diagnostics destination shows all providers. The Back button and Escape follow contextual history, after open dialogs and tooltips. Returning waits for the original control to be available. Direct rail navigation resets this history. Hidden integration panels retain drafts. Leaving uses the editor’s own guard. A billing review, launcher change or approval decision still requires its original confirmation.

## Visible differences and reasons

| Area | Application behavior and rationale |
| --- | --- |
| Frame and Workbench | Settings occupies the app surface below any native caption. Close, Workbench and the existing session list keep the real session lifecycle and keyboard return path. The session menu provides the contextual links. The demo's fabricated tasks, About page, reset, simulated window-size switch and demo toasts have no corresponding production operation. Resize the actual window for the narrow layout. |
| Header and navigation | The current page retains a refresh action where the engine supports one. A Close action exits Settings. There is no combined connected counter or synthetic warning count because plugin presence, account eligibility and current access are separate facts. Theme and search use shared controls, tooltips and focus handling. The directory includes the existing notifications, spending and messaging destinations. |
| Appearance | The provider waves and marks follow the reference. Real logos, system fonts, v2 token colors, borders, spacing, icon geometry, focus rings, minimum hit areas and scroll gutters account for small size and alignment differences. Long status text wraps. Page content controls the breakpoints, so extra providers, zoom and a narrow native frame can collapse the controls sooner. High contrast omits decorative waves. |
| Integrations | A provider banner reports the actual plugin, launcher or account state. Only supported clients expose model, release and startup editors. Session-scoped model choices stay in New session. Native setup, trust, limits, offline checks, live sessions, pending changes and approvals can make this column taller. Advanced explanatory content stays in Integration details. Approval hooks retain review before save. |
| Funding | Subscription sign-in stays with its client. A separate Claude Agent entry appears when that session route is present. It retains its own account and budget UI. In desktop contexts that expose key setup, Access offers the matching API account and Spending controls offers the catalog. Keys still use the private desktop flow. A provider lacking a matching key route gets no substitute credential form. Adding an API account does not switch an existing subscription session. |
| Usage | The summary uses a weekly allowance only when a reading supports it and otherwise shows recent tokens. Missing, stale and failed readings are labeled. The detailed Usage page retains the period, model and session breakdowns, interactive chart, wallet currency, recorded charges and pending amounts where available. The Activity, Allowances and Budgets selector and the overview chart provide the tested #333 comparisons and reset information. Source rows follow the chart, so fewer rows are immediately visible than in the demo. Opening a row shows the model picker and session breakdown. Grok CLI and Grok Build retain separate identities. A session with no matching Integration shows only its usage shortcut. The demo’s illustrative figures and invented plan names are absent. The separate Spending controls page keeps defaults, overrides, monitored budgets, holds and acknowledgements together. |
| Access | The provider-specific links sit above the existing browser and messaging controls. Global sign-out and project permissions retain their own scopes. Session pairs, project access, tools, limits and privacy remain nested editors. Financial changes go to Spending controls where review and consent are enforced. |
| Diagnostics | Readings come from the registry with account and client evidence, expiry and failure information. A provider filter groups only associated client channels, including image and version checks. A refresh reads evidence. It cannot manufacture a healthy result, start a connection or grant authority. |
| Knowledge and Settings | Project enrollment, collection policy, records and withdrawal depend on actual enrollment. An empty fixture shows the enrollment state. Theme, conversation display and width, notification placement and keyboard options use the real options and retain explanatory labels, so the page has more rows than the reference. |

## Verification

Review the [design gallery](design-gallery.md). Run `npm run test:design`, `npm run check` and `npm run build:web`. Use the synthetic Electron [capture harness](../experiments/ui-components/capture.mjs) with separate output directories, the local Electron executable and each of the following modes.

- `--preferences-only` exercises the Windows caption, keyboard navigation, theme, confirmation and guarded editors.
- `--agents-only` exercises provider switching, stale readings, native setup, accessible chart interaction, narrow layouts and zoom.
- `UI_PREVIEW_USAGE=1` with `--agents-only` exercises the #333 workflow, including the Statistics return path and suspended New session.
- `--checks-only` exercises refresh, revisions and spending approvals against a synthetic engine.
- `--plan-only` follows a Workbench session into its report.

Review the paired screenshots, the two theme variants, narrow and zoomed layouts, and the previous main captures. The matching review record identifies the exact candidate and any limits of the evidence. Never use a real key for these exercises.
