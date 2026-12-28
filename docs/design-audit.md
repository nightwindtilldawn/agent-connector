# Design System v2 · audit and migration

Base b5635e96 (#323). [Generated component and consumer inventory](design-inventory.md) covers the whole web/src tree, including rich text and feature styles. Use `node experiments/ui-components/audit.mjs --report` to get the file, line, rule and declaration for every flag. The inventory counts direct named imports, including icon exports. It does not infer how often a component appears at runtime.

## What to keep and what to change

| Area | Evidence and gap | Decision |
| --- | --- | --- |
| Foundations | AGENTS.md already requires ui/. The component guide documents the scale. The theme spec, styles.css and theme-contrast tests pair foregrounds with both palettes. Literal-length tests concentrate on ui.css. | Keep roles, font family and scales. Add a few aliases for recurring dimensions. Check declarations across feature files too. |
| Adoption | Settings, Team, billing and picker workflows compose shared fields, status and dialogs. Workbench.tsx alone has 70 review candidates. Messages, TopBar, Sidebar and TaskForms still own clickable surfaces. A native button in a composite is sometimes essential. | Preserve native semantics, drag handles and keyboard behavior. Identify duplicate interactions before migrating. No wholesale control substitution. |
| Sizing | #320's navigation has a local equal pair. #323 repeats decision-pair markup in roles, policy and folders. Actions wraps independent natural widths and Segmented sizes to text. Three RadioChoices columns rely on grouping.css for narrow layout. | Offer opt-in peer sizing in existing components. Compare long labels with loading and disabled siblings, then constrain by the available group width. Keep compact toolbars available. |
| Hierarchy | Inspector rows, project headings and checkout labels have local rules. The assignment trigger is 34px in project-details.css. Workstream heading uses 1.38em. Topic centers against a whole wrapped block. | Demonstrate one aligned inspector, nested edge, first-line help and stable end slot. Compose existing row, list and menu APIs. Avoid another inspector framework. |
| Information | Agents workspace already separates a provider summary from observations. Grouping hides evidence. Older activity, task and settings views mix permanent hints, multiple empty messages and identifiers with primary choices. | Separate actionable status from help and evidence. Before removing copy, check identity, risk, blockers and how to recover. Do not change provider or permission logic. |
| Accessibility | Existing dialog, tooltip, picker and menu implementations cover naming, keys and dismissal. Compact segmented options can be 22px tall. Some custom controls use roles or click handlers. Static tests cannot tell whether focus returns, names distinguish duplicate paths, or a fixed pane clips text. | Inspect rendered geometry, semantics and keyboard behavior at zoom. Review old composite controls individually before touching them. |
| Verification | test/ui-components.test.ts guards native control counts and shared token rules. Theme tests check contrast. experiments/ui-components covers Settings and Agents, teams-acceptance includes inspector workflows. CI runs the Team room interface. No shared interactive catalogue or systematic inspector matrix. | Add a synthetic gallery importing real UI and production CSS only, plus a single source-job check. Use structural invariants and independent visual review instead of pixel goldens. |

## Reading the queue

Initial scan of 201 files found 250 control candidates, 148 color literals, 1,115 metric declarations and one unresolved variable (styles.css .board-claim uses --border with a literal fallback). No undocumented shared tokens were detected. These are review candidates, not a count of user-visible defects. For example masks, syntax colors, circular radii and a visually hidden offset need different treatment from arbitrary padding. Dynamic CSS properties such as Sidebar's --side-w come from code.

The scanner uses Vite's JSX parser and the same PostCSS version already locked for Vite. It inspects native and ARIA controls, common click surfaces, static inline styles, CSS declaration values, custom properties and direct imports. It cannot prove intent, see every dynamic style or prove computed contrast. A per-file multiset fingerprints rule details independently of line shifts. A native tag can replace another identical tag in the same file without changing the total. Review the diff too.

## Migration order

1. Foundation only here. Keep old routes, navigation, theme selection and workflow data unchanged. Require evidence before opting an existing page into new behavior.
2. Workbench Inspector v4 next, subject to owner scope. Start with decision groups, hierarchy, duplicate session and checkout labels, short summaries and expandable evidence. Exercise permission loss, failed save, recovery and keyboard paths.
3. Tackle high counts in styles.css and workspace.css by affected feature. Replace redundant native implementations in Workbench, Messages and task forms when behavior matches. Retire each fingerprint in the same reviewed change.
4. Review specialist composites, charts, code and masks separately. Keep a justified exception with a narrow negative test if a semantic role cannot express it. Never refresh the baseline just to make CI pass.
