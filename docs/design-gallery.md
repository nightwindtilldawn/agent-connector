# Design gallery and review

Run `npm ci` in a clean checkout, then `npm run gallery`. Open the loopback preview URL printed by Vite. Stop it with Ctrl+C. This is a separate static build in dist/gallery-v2. It has no Workbench entry, engine connection, sign-in or provider calls. The controls act on disposable React state. Copy writes the displayed synthetic value to your clipboard.

- Compare shows independent light and dark documents. Use a preset or type a width from 280 to 960 and press Enter. The selected width is a maximum. Narrow windows stack the previews. Reset remounts the examples.
- Inspector demonstrates alignment, navigation, session selection, subject-specific administration and confirmation. Expand the path. Tab through the controls, move between radio choices with arrows and dismiss with Escape. Try the same transitions using the pointer.
- Controls shows busy, disabled and selected states. Hover over Refresh, focus it by keyboard, then compare the native radio and segmented groups. Fields includes a searchable 32-folder picker with two client directories. Type mobile or a missing name.
- Feedback juxtaposes independent examples of loading, empty, warning, failure and progress. Layers shows menus, dialog sizes, nested help and inline confirmation. Structure composes cards and groups. Do & avoid compares equal and natural tracks. Icons uses the exported SVGs.
- The [inventory](design-inventory.md) lists production consumers. Add shared examples in web/gallery/examples.tsx and extend the rendered checks for new states. Keep real profiles, destinations and data out of all fixtures.

## Verification

Run `npm run test:design` from the repository root. CI runs it once in the source job. It checks scanner fixtures and debt, builds the gallery and runs a hidden Electron window with an ephemeral profile and network requests blocked. The generated PNGs in dist/ds are evidence for people. The automated checks assert geometry and interaction, never pixel equality. Preserve screenshots outside dist for review. Compare focused, narrow, zoomed and normal views of your actual feature too. The gallery does not replace workflow tests.

The matrix places the real components in a constrained column in a desktop viewport. It measures both themes at 280, 320, 400 and 480 CSS px at 100%, 125%, 150% and 200% zoom, plus threshold cases and four peers. It also exercises a 640 px window under zoom, menu and dialog focus, native and roving choices, a filtered picker, accessible names from Chromium, sample contrast, and forced-color focus. Use [the guide](ui-components.md) for Settings, Workbench, Team and other feature captures.

Run `node experiments/ui-components/audit.mjs --report` to inspect individual entries. After retiring entries use `node experiments/ui-components/audit.mjs --reduce --inventory`. This refuses added debt. Refresh the consumer list with `--inventory` after moving imports. Never edit fingerprints to hide a change. See [scope and limitations](design-audit.md). Existing theme, semantic and adoption tests remain required.
