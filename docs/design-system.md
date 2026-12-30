# Agent Connector design system v2

For new and changed surfaces in the Windows app and browser. Use the [component API and tokens](ui-components.md), [palette](ui-color-theme-spec.md) and [inventory](design-inventory.md). This standard refines those rules. Existing exceptions are tracked in the [migration queue](design-audit.md).

## Evidence and decisions

Use spacing to show relationships before adding borders. Keep the existing four-pixel scale and half steps. [Fluent 2 layout](https://fluent2.microsoft.design/layout) explains grouping and spacing. Use familiar control positions and let the content adapt to the available window. [Apple HIG layout](https://developer.apple.com/design/human-interface-guidelines/layout) describes familiar relationships. Adapt the pane to its allocated width even when the outer window is wide, following [Material 3 adaptive supporting panes](https://developer.android.com/reference/kotlin/androidx/compose/material3/adaptive/layout/SupportingPaneScaffold.composable). Keep people oriented when revealing detail. [Primer progressive disclosure](https://primer.style/product/ui-patterns/progressive-disclosure/) and [action menus](https://primer.style/product/components/action-menu/guidelines/) inform our evidence and administration patterns.

Use visible feedback, prevention and recognizable choices, following [Nielsen's usability heuristics](https://www.nngroup.com/articles/ten-usability-heuristics/). The following are local acceptance rules. The pixel sizes, grouping thresholds and number of steps are project decisions.

| Principle | Implementation and example | Exception | Acceptance |
| --- | --- | --- | --- |
| Jakob’s Law | Keep shared conventions. A row opens with Enter, Cancel leaves the current object unchanged. | A native text editor keeps native shortcuts. | Operate the same command from two providers using the same key sequence. |
| Proximity | Group a label and its icon at 6 px, related blocks at 12, sections at 24. | Compact list items may share a divider. | The gap to the next group exceeds the internal gap. |
| Similarity | Use the same variant and size for equivalent controls. Give adjacent peer choices equal cells. | A search box and filter icon perform different jobs. | Changing selection, availability or busy state leaves equal peer heights and widths within 1 CSS px. |
| Visual hierarchy | Start with the subject, then decision, then context. Use one primary action per decision. | Read-only summaries need no primary action. | Titles, rows and actions share a gutter. Nested groups align independently. |
| Hick’s Law | Keep frequent actions visible. Put rename and archive in one subject-named menu. | Time-critical Stop stays visible even if rare. | A common action takes one activation. Administration takes one menu plus selection before any confirmation. |
| Fitts’s Law | Make the entire labeled row interactive. Give help a 24 px target and an overflow trigger 34 px. | Inline links within prose follow text metrics. | Measure target boxes, not glyphs. New standalone interactive targets are at least 24 by 24 CSS px. |
| Progressive disclosure | Use InfoHelp for optional explanation, Disclosure for evidence and full paths. | Costs, data loss, blockers and errors must remain visible. | Required decisions are possible without opening help. Escape dismisses the top layer only. |
| Recognition over recall | Show enough context to disambiguate two folders called client. Include distinct parent or branch in visible and accessible names. | Opaque IDs remain expandable when ordinary labels suffice. | A keyboard user can distinguish choices before activating or copying. |
| Error prevention | Use the existing confirmation path for removal, name the exact target and lost access, focus Cancel. Recheck authority on submit. | Harmless local filter changes are reversible immediately. | Cancel, stale subject, disabled or repeated activation cannot commit a destructive change. |
| Visibility of status | Distinguish loading, empty, permission loss, busy, saved and failed. Announce important changes and retain recovery actions. | Decorative progress uses a nearby named status. | No false empty state during load, no color-only failure, no duplicate action while busy. |
| Accessibility | Use native controls and named groups. Provide an obvious focus outline, accessible name and state. | Composite radios use one Tab stop plus arrows. | Tab, Shift+Tab, arrows, Enter, Space and Escape work where applicable. Focus returns to the opener or a logical successor. |
| Responsive desktop | Reflow by available space. Wrap whole labels and stack the whole peer group. Keep the primary action reachable. | A code or data grid may scroll inside its own region when the layout carries meaning. | At all test widths and zooms no lost content, unintended horizontal scroll, overlap or one-letter columns. |
| Density and content economy | One concise empty message per collection with a next step when possible. Prefer a summary to permanent instructions. | Show independent failures separately when recovery differs. | No repeated instructions, empty cards per absent optional field or hidden prerequisites. |

## Layout contract

Use Segoe UI Variable through the shared font. Use real headings in logical order regardless of styling. Page and dialog titles use xl (15), subsection and row labels lg (14) semibold, controls md (13), secondary text sm (12), short technical labels xs (11). Compact ListRow labels use md medium and become semibold on selection. Default to normal line height, tight for compact multiline buttons. Never shrink text to fit. Use mono for paths, IDs and commands. Keep repeated end values in an aligned end track with tabular digits and reserve the chevron slot only for navigation.

Use ui-inspector for a 20 px inset and 12 px vertical rhythm, ui-subsection for one 16 px step. Keep the same start edge within a level (1 px tolerance). Keep leading marks the same size or reserve their slot. Do not indent every label independently. Pair a heading with InfoHelp inside ui-topic. Use the shared border width, control radius md, panels lg, cards xl and dialogs 2xl. Reserve popover and dialog shadows for raised surfaces. Use the shared focus ring even on selected items. Respect reduced motion and forced colors.

Use the standard 28 px control height, compact 24 px where space is constrained, 32 px for main peer actions. Use the existing 8 or 12 px control padding. Peers may grow vertically together. Put short options in Segmented, explanatory alternatives in RadioChoices or ChoiceList and a long candidate set in Picker. Keep native radio selection distinct from an immediate command. For list rows supply subject, discriminating secondary text, optional status and an independent end action. Keep the full path selectable in a CopyField under a disclosure. EmptyState replaces an empty list. Errors use Notice or FieldMessage alongside the recovery control. Dialog provides the name, scrollable body and footer. Keep the cancel action first and reserve danger fill for the final destructive action.

### Rows with a secondary action

When a row opens an item and a trailing control acts on the same item, extend the subtle hover or focus-within background across the whole row, including the trailing control. Keep one outer radius and the same inset on both ends. Show a distinct local hover, pressed state and visible keyboard focus on the specific control. Keep the primary label readable while pointing at either action. Do not apply a shared action highlight to unrelated controls or a whole group.

Use sibling controls with separate accessible names, hit targets and tab stops. The primary target fills the row up to the secondary target. Each activation performs only its own action. For example, a finished session opens its conversation, while its × dismisses only that reminder. Name the icon action and identify the affected item for assistive technology. Keep the target at least 24 × 24 CSS pixels. Preserve the distinct focus indicator in forced colors.

Review the row at both targets in light and dark themes and with a long label at narrow width. Check for gaps in the shared highlight, a visible change of target, and independent pointer and keyboard activation. An icon tooltip must describe the secondary action without covering the row label.

### Settings density and window controls

- Put a single preference in a SettingRow. Combine related choices in a section. Give a page to several related sections or a substantial workflow. A single command such as signing out paired browsers belongs beside access controls, with its own explicit confirmation.
- Center everyday preferences in a compact window. Let management views grow for real lists, records and editors. Use the available space at narrow widths and high zoom. Remove filler previews, repeated instructions and links that merely repeat the navigation. Keep scope, consequences and recovery visible.
- Preserve one editor per decision. For example, Access & Security can take someone to installation trust in Integrations without copying its permissions. Keep old names searchable and reveal consolidated rows on selection.
- Reserve the native caption above Settings and nested dialogs. Verify Back and Close in a Windows window with the application title bar. Check native hit testing as well as pointer activation, keyboard focus return, unsaved edits and confirmation cancellation. A scripted DOM click alone cannot establish that Windows delivers the click.

## Accessibility and evidence

Target [WCAG 2.2 AA](https://www.w3.org/TR/WCAG22/), especially keyboard access (2.1.1), focus order, visibility and non-obscuration (2.4.3, 2.4.7, 2.4.11), target size (2.5.8), name/role/value and status (4.1.2–3). Require 4.5:1 for ordinary text, 3:1 for qualifying large text and essential active control indicators (1.4.3, 1.4.11). Inactive controls have exceptions. Keep their reasons readable separately. Preserve content at 200% text resize and check [reflow at 320 CSS px](https://www.w3.org/WAI/WCAG22/Understanding/reflow.html). Follow [WAI modal keyboard guidance](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/). Rendered samples and palette tests cannot certify full conformance. Inspect semantic reading order, zoom, assistive technology, forced colors, meaningful copy and task completion during feature review.

## Settings design standard

Apply this standard to every new or migrated Settings destination and to any management view that replaces one. Include the affected workflow in review. Existing pages can migrate incrementally. The [directory](../web/src/settings-routes.ts) finds sections and already focuses individual rows for General and Browser access. Require direct navigation to the relevant control as each page migrates.

### Choose the destination and scope

Give each decision one editor. Identify what changes, for whom, for how long, and who can change it. Show the effective value and its source elsewhere, with a link back to that editor. Use the same validation and authorization on every path.

Keep durable preferences, provider configuration and governance in Settings. Keep running work, reports, records and troubleshooting where people use them. Leave a summary and a route to the relevant subject. Preserve existing shortcuts such as the allowance ring. Group navigation under visible headings without introducing another selection step. Keep the current title and **Browse all** reachable in compact layouts.

Keep the seven Settings destinations under two headings. **Preferences** contains **General** and **Notifications**. **Management** contains **Integrations**, **Usage & Billing**, **Access & Security**, **Knowledge** and **Diagnostics**. Group setup by provider and project controls by workspace. Keep old names such as Agents and Capabilities searchable. Add a destination only for a distinct task that meets the [density rules](#settings-density-and-window-controls).

| Decision | Authoritative destination | Keep separate |
| --- | --- | --- |
| Appearance, conversation display and width | General, with the actual browser or desktop scope shown | A session override and the inherited value |
| [Traditional strip and Agent HUD](notification-design.md), position and shortcut | Notifications | The shortcut remains available when floating notifications are off. |
| Browser access | Access & Security, in one row | Confirm signing out all paired browsers. Keep cancellation safe. |
| Connection, qualified installation and startup | Integrations, in the provider's setup | Filesystem trust, billing consent and launch are separate decisions. Selecting a release does not start it. |
| Model for a new session | New session where supported | A model bound to a qualified installation, a model offered now and a model seen in past usage mean different things. |
| Default spending rule or provider override | Usage & Billing, showing inheritance and the effective rule | Usage, allowance and outstanding reservations. Provider Managed requires explicit owner consent for each provider and does not impose a Connector spending ceiling. |
| Messaging and knowledge access | Access & Security for directions, pairs and communication limits. Knowledge for enrollment and memory sharing. | Registering a project, enrolling it and granting access are distinct. Record inspection belongs with the records. |
| What a Team run can do without asking | That run in Team | A run-specific decision must never become a project or account default through navigation. |

### Choose a layout

Compose the [shared components](ui-components.md) for the task. Reuse the existing page shell. A management detail can contain a policy form. A single subject can open directly.

| Pattern | Reading and interaction order | Example |
| --- | --- | --- |
| Preference or policy form | Scope and current value → related rows → controls and relevant consequences → form actions if needed | Conversation width or a provider's billing override |
| Management | Current status and blockers → list of subjects → selected detail → return to the originating row | Provider setup or approved session pairs. Offer filtering when the list warrants it. |
| Report or diagnostics | Question and scope → time window or freshness → summary → relevant records and evidence → safe next step | Allowance with reset time, or a failed capability check with its reason. Provide a table alternative to a chart. Diagnostics need no chart. |

Use one title and only the context needed to distinguish the subject. Put page actions in the [shared header](ui-components.md#page-refresh) and the decision's action beside its form or subject. Read-only pages need no primary action. Keep the shared page gutter and the existing 50rem form width target. A split workspace or report can use more room. Align title, groups and rows within each pane. Use `SettingsGroup` and `SettingRow` with the control on the right, stacking below the label for long choices or narrow containers. Use equal peer controls and the typography above. Check the available pane width even in a wide window.

### Keep actions predictable

- **Immediate or drafted.** Apply reversible local choices immediately and show their state. Explicit edits keep their existing save boundaries. Save commits the named draft only. Discard drops that draft. Stay cancels pending navigation. Cancel in a confirmation leaves the editor and its changes intact. Preserve separate drafts for messaging limits and retention, and for each billing rule. Retain input on errors, conflicts and unconfirmed saves. Show how to retry or review current values.
- **Consequences.** Keep cost exposure, affected scope, blockers, destructive effects and recovery visible before the choice. Use `Disclosure` for optional technical detail, full paths and evidence. Separate destructive administration from routine choices within the affected subject. Keep urgent Stop and Revoke reachable. Name the exact target, focus the safe option and prevent duplicate submissions. Recheck identity, revision and authority at submission.
- **Feedback.** Distinguish loading, empty, unavailable, restricted, stale and failed states in words. Pair status with its time and source where relevant. Use `PageRefresh` for page refresh, `EmptyState` for an empty list, `Notice` for page errors and `FieldMessage` for the relevant field. Preserve the last known state on failed refresh and mark it stale. Displaying a capability never grants it.
- **Authority.** Preserve the existing desktop and paired-browser rules per action. For example, a paired browser may read and withdraw a Team run’s policy. Only the desktop owner can grant or replace it or change billing. Keep unavailable actions hidden where required. Never expose a protected subject or previous selection through a summary, history or search. Explain disabled actions where disclosure is allowed.

### Management interactions

- Put the primary action in the page header. Use the shared plus icon for adding. Keep navigation shortcuts separate from connection, trust and payment. “Hide” affects visibility only. Keep missing shortcuts manageable and preserve unsaved work.
- Use `PageRefresh` in the header and `RefreshButton` beside a section. Name the scope in the accessible tooltip. Use the same target size, busy spin and disabled behavior. Keep a read retry separate from a provider request or a write. Actions that start a new account request, apply changes or retry a write still need explicit text.
- Use `SettingsGroup framed` for a card or `ui-framed-groups` for a management region. Place `NavRow` or `Jump` directly inside. The entire row must take hover and press, with inset separators, text aligned to adjacent controls, rounded outside corners and visible keyboard focus. Keep the row gutter on the group so narrow panes can reduce it once.
- Use `Dialog side="details"` for inspection. It occupies 460 CSS pixels on desktop and the full available width through 600 CSS pixels. Keep the window controls clear, close one layer on Escape and return focus to its trigger. Use suspension for persistent editors. Keep live session actions reachable with the drawer closed.
- Show setup state, account and current confirmed capabilities in words. Keep raw values, file locations and installation data under Advanced or Diagnostics. Use a settings row for API status with requirements or setup behind a contextual action. Preview must identify its restrictions before activation.
- Align headings and content on one grid. Give a chart one enclosing surface. Reuse its metric controls to show totals, keep costs and pending amounts visible and keep the accessible data table.

### Find, leave and return

1. Reuse the [section list](../web/src/settings-routes.ts) and [Browse all](../web/src/SettingsDirectory.tsx). Preserve IDs, previous names and meaningful aliases. Index public labels locally. Do not index account, project, evidence or session data. Searching must not launch a client, query a model catalogue or request credentials.
2. For migrated destinations, distinguish ambiguous results by scope. Open the relevant nested view, reveal the setting and move focus after it loads, even when its section is already selected. For example, **Grok budget** should reveal the provider override in Usage & Billing, and **Session pairs** should open that subpage under Access & Security. Navigation must never submit, grant permission, trigger a diagnostic probe or replay a paid operation.
3. Opening, searching or dismissing **Browse all** leaves a draft untouched. Route selection of a result, tab or subject changes, contextual links, Back and Close through the existing editor guards. Preserve the suspended caller. Escape dismisses the innermost layer first. Messaging blocks leaving while dirty. After saving or discarding, the user chooses again. Billing can defer a destination. Resume it exactly once after the last draft is resolved, unless the user chose Stay. Restore the originating subject, focused control and scroll position in the correct pane. If that subject vanished, return to the closest safe parent and explain why.
4. From New session, keep the project and name when visiting setup. On return, refresh available choices and invalidate obsolete previews. If creation already succeeded, return to that session without creating another.

### Settings review checklist

Record these checks in each migration PR alongside the [UI review checklist](ui-components.md#review-checklist). Name the reason for any inapplicable case.

- Map the old controls and entry points to their destinations. Identify each editor, scope, layout, inherited value, save behavior and permission boundary. Confirm no lost action or second editor.
- Test visible labels, old names and ambiguous terms. Exercise direct entry and Back from another section and within the same section. Verify restored focus, scroll and drafts with delayed data. Include an unavailable or removed subject.
- Exercise immediate, dirty, saving, failed, stale, denied, cancelled and successful paths as applicable. Check keyboard dismissal, repeated activation and a case where a paired browser can perform only some of the desktop actions. Verify no unintended writes, launches, paid retries or authority changes.
- Use synthetic evidence in both themes, a narrow pane inside a wide window, 320 CSS px, 100–200% zoom, long labels and forced colors. Check accessible names, keyboard order, visible focus, state announcements and equal peer sizing. For provider lists include all supported providers, an unknown provider and a larger list. Preserve confirmation text and recovery controls at every size.
- Include before and after captures, workflow results and independent source and visual review. Retain the previous entry points until the replacement passes these checks.

## Experiment record

In a hidden Electron window with the production font and synthetic controls the natural buttons measured 64 and 144 px. Segments were 56 and 128 px. The wrapped heading moved help 11 px off the first line. In the proposed grid at 320 px the busy label wrapped, so equal columns alone left heights of 32 and 43 px. Stretching both axes produced two 136 by 43 px buttons. At 280 px both stack at 240 by 32. At 480 px both fit at 216 by 32. A 24 px first line puts the target within 1 px. The narrow sample grew from 229 to 321 px, the wide sample from 213 to 223. The extra space buys predictable targets without another click. Keep natural sizing for mixed toolbars. Compare the actual components again before adopting in any page.
