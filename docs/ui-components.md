# Interface components and design tokens

Agent Connector has one component system, in `web/src/ui/`. A new page, provider, setting or feature composes it
first. Write a new control only when no component fits, and then add it to `web/src/ui/` and to this guide.
Don't write it inside the page.

- **Colour** comes from the theme roles in `web/src/styles.css`, defined in
  [ui-color-theme-spec.md](ui-color-theme-spec.md): `--color-bg-*`, `--color-fg-*`, `--color-border-*`,
  `--color-accent-*`, and success, warning, danger and info. The values differ by theme.
- **Every other design value** comes from the tokens in `web/src/ui/tokens.css`. These are the same in both themes.
- **Components** live in `web/src/ui/*.tsx`, exported from `web/src/ui/index.ts`. Their styles are in
  `web/src/ui/ui.css` and use only tokens and colour roles.

`test/ui-components.test.ts` checks this. It fails when `ui.css` uses a token that isn't defined or a literal
colour, when a token is missing from this guide, when a Settings page draws its own button or an unstyled field,
or when an older control class (see [Adoption](#adoption)) appears in a new file.

## Design system v2

Inspect the [interactive gallery](design-gallery.md) first. Apply [the universal interaction and acceptance rules](design-system.md) to every changed surface.

- Use `<Actions peers>` for peer Buttons, `<Segmented peers>` for short exclusive views and `<RadioChoices peers>` for alternatives. The group fills its parent. Two controls share a row at 256 CSS px of group content width, three at 384. Otherwise all stack together. Four or more always stack. For longer descriptions force `stacked` on RadioChoices. Keep one level of direct children and avoid shrink-to-fit parents. For an async action that can wrap, give Button an icon in its resting state so the spinner replaces it without changing the line count. Natural Actions is for mixed toolbars. Existing decision-pair remains supported.
- Apply `ui-inspector` to the containing section and `ui-subsection` for nested content. They use `--inspector-gutter` (20 px) and `--subsection-indent` (16 px). In a ui-topic put the label element first and InfoHelp second. Its 16 px glyph uses a 24 px target aligned to the first line. Use NavRow for navigation and ListRow for selectable sessions, roles and directories. Inside the inspector their secondary text and CopyField values wrap.
- For administration use a contextual Menu with `className="ui-context-trigger"` and a specific label. `--context-trigger` is the 34 px square target.

## Principles

- **One visual language.** A provider is identified by its logo and name, never by its own colours or layout.
  Every agent card has the same structure; a provider shows only the parts it supports.
- **Each colour has a meaning.** Accent marks selection and the main action. Success, warning and danger mark
  state. A state always shows an icon or text with its colour, never colour alone.
- **Little text up front, more on request.** A setting gets a one-line label and a short help line. Background,
  file paths and commands go in a `Disclosure`.
- **Fixed spacing.** Controls side by side sit `--gap-controls` apart, inside `Actions`. Blocks inside a card or
  group are `--gap-stack` apart, and groups on a page `--gap-section`. Don't add margins between neighbouring
  controls.
- **Keyboard first.** Every control is reachable with Tab and shows `--color-focus-ring` as an outline on focus.
  Radio groups move with the arrow keys. Escape closes the innermost layer first: a tooltip, then a confirmation,
  then the dialog.
- **Drafts survive.** A refresh replaces only what the engine reports. Text being typed in a field stays, and a
  failed refresh or save leaves the page as it was.

### Inspectors and decisions

- **Jakob’s law.** Use familiar settings rows. A chevron opens detail, a disclosure reveals related
  content in place, and a native radio marks one choice. Use `RadioChoices` for a single selection.
  Tab enters and leaves, arrows move and select, and Space can explicitly review a checked default.
  A choice edits a draft. Save only on explicit confirmation. Escape dismisses help first, then
  returns from review to the intact draft, then closes the dialog and restores trigger focus.
- **Proximity.** Put a field label closer to its field than to the next field. Use the inline gap within
  a topic and a stack gap between topics. Keep consequences and blockers beside the pending decision,
  evidence under its subject, redirect destinations under the redirect choice and actions inside the
  folder they affect. Keep current counts separate from history.
- **Similarity.** Use one outer gutter for titles, rules and content (space-5), and one indent step
  (space-4) for each level, reduced together on small surfaces. Align label, value and chevron tracks
  across sections. Reserve the final track for static counts without drawing a chevron. For adjacent
  peers use `decision-pair` or equal grid tracks like `repeat(3,minmax(0,1fr))`, equal row heights
  and one gap. Stack the entire group at full width before labels stop fitting. Selected, disabled
  and busy states keep their geometry. Pair color with a mark or text.
- **Visual hierarchy.** Lead with names and current decisions. Keep timestamps and identifiers
  quieter, readable and selectable. Use one primary action, after Cancel or Back. Use `InfoHelp`
  in a `ui-topic` for optional context. Center the 14–16 px block SVG with a symmetric viewBox in
  a 24–28 px target on the label line using inline flex and center alignment, without pixel offsets.
  Support pointer, touch, Enter and Space. Keep help on screen and dismiss on outside click or Escape.
  Leave errors, access loss and required steps visible.

For occasional administrative actions, put an always-visible neutral 34 px square contextual
`Menu` trigger opposite the badge. Center their boxes. Name the trigger for the subject. Align the
badge at the gutter, session text one step in and read-only metadata two steps in. Keep frequent
actions visible. Bind the menu to the exact row, support Home, End, arrows and Escape and separate
destructive text with a divider. Confirm removal in its own `Dialog`, focusing Cancel. Name the
target, scope and actual lost permissions. Revalidate identity before sending. Restore focus and
scroll on cancel, or focus a neighboring action after success. Use solid danger only for confirmation.

Run `node experiments/teams-acceptance/ui-m4-m5/inspect.mjs` after `npm run build:web`.
Check rendered peer dimensions, shared edges and icon/label centers within one CSS pixel at
280, 320, 400 and 480 px in both themes at 100% and 200%. Exercise long labels, focus outlines,
keyboard-only review and cancellation, and distinguish draft decisions without relying on color.

## Design tokens

### Type

| Token | Value | Use |
| --- | --- | --- |
| `--font-ui` | Segoe UI Variable, system | All interface text |
| `--font-mono` | Cascadia Mono, Consolas | Code, paths, keys, IDs |
| `--font-size-xs` | 11px | Badges, uppercase group titles, field ranges |
| `--font-size-sm` | 12px | Help, metadata, secondary text, notices |
| `--font-size-md` | 13px | Controls: buttons, inputs, options; card section labels |
| `--font-size-lg` | 14px | Setting labels, body text |
| `--font-size-xl` | 15px | Page and dialog titles |
| `--font-weight-regular` | 400 | Text |
| `--font-weight-medium` | 500 | Rarely: a quieter emphasis |
| `--font-weight-semibold` | 600 | Labels, titles, the selected option |
| `--line-height-tight` | 1.25 | One-line labels and confirmations |
| `--line-height-normal` | 1.45 | Help and paragraphs |
| `--letter-spacing-caps` | 0.04em | Uppercase group titles |

### Spacing

The scale is on a 4px grid with half steps below 12px: `--space-0-5` (2px), `--space-1` (4px), `--space-1-5`
(6px), `--space-2` (8px), `--space-2-5` (10px, the inside of a card and a row), `--space-3` (12px), `--space-4`
(16px), `--space-5` (20px), `--space-6` (24px), `--space-7` (28px) and `--space-8` (32px). Margins, paddings and
gaps in `ui.css` use only these tokens; `test/ui-components.test.ts` checks it. Prefer the named purposes:

| Token | Value | Use |
| --- | --- | --- |
| `--gap-controls` | 8px | Between controls side by side (`Actions`) |
| `--gap-inline` | 6px | An icon and its text, a dot and its label |
| `--gap-stack` | 12px | Blocks inside a card or group, and a page's notices |
| `--gap-section` | 24px | Between groups on a page |
| `--row-gutter` | 20px | Framed settings groups. Reduce to 12px in narrow panes. Links extend across the gutter. |
| `--row-corner` | Outer radius less border width | First and last navigation rows inside a framed group |
| `--caption-height` | 0px | Reserved height above a details drawer. The desktop shell overrides it for window controls. |
| `--page-inline` | 28px | A settings page's side margin |

### Controls

| Token | Value | Use |
| --- | --- | --- |
| `--control-height-sm` | 24px | Small buttons inside lists and copy fields |
| `--control-height-md` | 28px | Buttons, inputs, selects, icon buttons |
| `--control-height-lg` | 32px | Segmented controls |
| `--control-padding-inline` | 12px | A button's or option's side padding |
| `--control-padding-inline-sm` | 8px | The same, small |
| `--icon-size-sm` | 14px | Icons in text, notices, fields and disclosures |
| `--icon-size-md` | 16px | Icons in icon buttons and chevrons |

### Shape, borders and focus

| Token | Value | Use |
| --- | --- | --- |
| `--radius-xs` | 3px | Inline code |
| `--radius-sm` | 4px | Disclosure summaries, small focus targets |
| `--radius-md` | 6px | Controls |
| `--radius-lg` | 8px | Notices, panels, segmented controls, tooltips |
| `--radius-xl` | 10px | Cards |
| `--radius-2xl` | 12px | Dialogs |
| `--radius-pill` | 999px | Badges, switches |
| `--border-width` | 1px | All borders |
| `--field-fill` | 8% of the text colour | The fill of a field without a frame (`ui-soft-fields`) |
| `--field-line` | `--color-border-control` | The line under that field |
| `--focus-ring-width` | 2px | The focus outline |
| `--focus-ring-offset` | 2px | Outside a control with its own fill |
| `--focus-ring-inset` | -2px | Inside a full-width row |

### Motion, elevation and layers

| Token | Value | Use |
| --- | --- | --- |
| `--duration-fast` | 120ms | Tooltips, switch knob |
| `--duration-normal` | 150ms | Hover and selection |
| `--duration-slow` | 220ms | Reserved for larger movements |
| `--duration-spin` | 800ms | One turn of a spinner or a busy icon |
| `--easing-standard` | cubic-bezier(0.2, 0, 0, 1) | All transitions |
| `--shadow-popover` | — | Tooltips and menus |
| `--shadow-dialog` | — | Dialogs |
| `--shadow-knob` | — | A switch's knob |
| `--switch-knob` | #ffffff | A switch's knob while off (see [Exceptions](#exceptions)) |
| `--layer-popover` | 50 | Tooltips and menus |
| `--layer-dialog` | 100 | Dialogs |
| `--dialog-height-max` | — | The most a dialog is tall: it ends under the app's title bar in any window |

Animation stops under `prefers-reduced-motion`: a spinner stays a still arc and a busy icon dims, while its button
keeps `aria-busy`. In Windows high-contrast mode (`forced-colors`), switches, selected options and badges keep a
visible system-colour outline.

## Components

Import them from `./ui/index.ts`.

### Actions and buttons

| Component | Use | Notes |
| --- | --- | --- |
| `Button` | Any action with a text label | `variant`: `secondary` (default), `primary` (the main action; at most one per form), `danger` (confirms destruction), `danger-quiet` (starts a destructive action), `quiet` (low emphasis). Use `wrap` for a long action or rule that must remain readable in a narrow card. `size="sm"` inside lists. `busy` shows a spinner, sets `aria-busy` and ignores clicks. Give it a `subject` (what it does, and to what) when its page can be read again while it is held: a press then acts only if that is the same at its release as at its start, by mouse, touch, Space or Enter, and a key held down presses once. A button that writes says in its `subject` everything its request carries (which project, which run, which record, and the request itself), and sends what it was drawn with: make both from one value, as `pressSends` in `web/src/TeamParts.tsx` does, and build nothing of the request anew when the press is released. |
| `IconButton` | An action shown only as an icon (refresh, close, back) | `label` is required. It becomes the accessible name and the tooltip. `subject`, as on `Button`, where the page can change what it does while it is held. `busy` with `spinIcon` turns the icon itself while working. |
| `Actions` | Every group of adjacent controls | Spacing is `--gap-controls`. `align="end"` for a form's closing actions. |
| `Confirm` | A destructive or wide-reaching action | Asks in place, as a two-step action. Focus moves to Cancel and returns to the opener. Use `danger` when it deletes or revokes. Give it a `subject` (an id, with its revision) when what it is about can change behind it: the question then closes and says so, and confirms nothing. Where confirming writes, the `subject` is everything the request carries, as on a `Button` (`confirmSends`). While it is `disabled`, an open question can only be cancelled. For a switch that needs confirmation before enabling, use `trigger` to replace the whole setting row with the question. Pass the supplied ref to the switch for focus restoration and keep its value unchanged until confirmation succeeds. |
| `CopyField` | A path or command the owner copies | Shows the value in monospace with a small Copy button, and announces "Copied". |
| `Menu` | A button that opens a short list: choose one of several (who leads), or pick an action or a text to insert | `label` names the button; `children` replace its text. Each item has `label`, optional `help`, `mark`, `group` (a heading before it), `disabled`, and `checked` where the list is a choice of one (the item is then a `menuitemradio`). A long `label` takes two lines and is then cut; `tail` is the short part that tells two items with the same label apart, drawn beside the label and never cut, and `title` is the whole name on hover. Each row follows its press like a `Button` (`usePress`): `subject` says what a press on it is a press on (the item's `id` when it is left out), so a press that began before the page showed another thing chooses nothing. Give it whenever a choice writes something. While `disabled`, an open list closes. `footer` adds a row under the list for a related action: give its button `role="menuitem"` and `tabIndex={-1}`, and the arrow keys reach it like an item. Arrow keys, Home and End move; Enter or Space chooses; Escape or a press outside closes and gives the focus back to the button. `align="end"` and `up` say which way it opens, and the list is then moved until all of it is in the window (`shiftInto` in `web/src/ui/fit.ts`), so it can stand on a button anywhere in a narrow one. |

Page actions go in the dialog header, just before Close, as an `IconButton` inside `SettingsHeaderActions`
(exported from `settingsParts.tsx`). A page's refresh is `PageRefresh` (below). Never put a standalone page-level
button at the bottom of a page.

### Page refresh

A Settings page whose state changes outside it, such as agent status or usage, has one refresh: `PageRefresh`
from `settingsParts.tsx`. Agents, Usage & Billing and Capabilities use it.

```tsx
<PageRefresh label="Refresh usage and billing" busy={loading} disabled={saving} refresh={reload}
  progress="Reading usage and billing…" done="Usage and billing updated." />
```

- **Place.** It renders in the header, right before Close, at the same place on every page. The page draws no
  other refresh button.
- **On entry.** The page reads its state when it opens, without a click. Pass `busy` during every read, the first
  one included, and the icon turns.
- **Name and tooltip.** `label` says what is refreshed ("Refresh agent status"). It is the accessible name and the
  tooltip.
- **Announcements.** Screen readers hear `progress` while a read runs. After a refresh someone asked for, they
  hear `done`.
- **Drafts.** `refresh` resolves `true` once the page shows the new state. A refresh replaces only what the engine
  reports. A field being edited keeps its draft unless the saved value itself changed. Key replaceable editors by the saved
  revision. Retain unsaved billing drafts across revision changes and require explicit review of the changed terms.
- **Failure.** `refresh` resolves `false` when any of its reads fails, even if others worked. The page shows what
  it could read, keeps the rest as it was, drafts included, and shows a danger `Notice` at the top titled "<what>
  not updated". A read in the background (an engine event) stays quiet and keeps the last good state. Reads that
  overlap are numbered: an older answer never replaces a newer one, and a failed read is excused only when a newer
  read has succeeded and is shown, never merely because a newer one started. The next refresh that succeeds removes the notice. A
  failed first read shows the same notice, and the header refresh retries.
- **Not now.** Pass `disabled` while another operation, such as a save, would race the read.

A control that reloads only one section of a page, such as Shared Memory's "Refresh access", stays a `Button` in
that section and names what it reloads. A page without `PageRefresh` may offer the retry in its load-failure
`Notice` instead. `test/ui-components.test.ts` keeps the refresh icon and the header slot to `PageRefresh`.

### Tooltips

`IconButton` gives every icon-only button a tooltip with its name. For your own trigger, use
`useTooltip(text, { describes })`. It uses the native `interestfor` and `popover="hint"` where Chromium has them,
and a small script elsewhere. The tooltip opens after a short delay on hover or keyboard focus and closes on
Escape. The Settings dialog lets that first Escape close only the tooltip. Use `describes` only when the tooltip
adds information the name lacks; it then becomes the trigger's description.

### Choices

| Component | Use |
| --- | --- |
| `Switch` | A setting that takes effect immediately. Pass `state` to show On/Off (or your own word) beside it. Every switch in Settings shows its state. When the decision can change during a press, pass the same `subject` as the confirmation. |
| `Checkbox` | An option inside a form that is saved with the form, or a consent. `consent` for a sentence or two the person confirms; `help` for a line under the label. Other attributes (`aria-label`, `value`) reach the native input. |
| `Segmented` | One of two to four short options, applied at once. Arrow keys move the selection. `size="sm"` inside panels. |
| `ChoiceList` | One of a few options, each needing a line of explanation. Labels may include a measured quantity or status. Keep the label free of nested controls. |
| `Select` | One of many options, or options that change at run time. |

### Fields

| Component | Use |
| --- | --- |
| `TextField` | Short text. Where its description stands beside it, as in a settings row, pass that element's id as `aria-describedby`: it is added to the field's own error and help. |
| `FolderField` | A folder, typed as a full path. A folder icon shows what it takes. |
| `NumberField` | A number with `unit`, `min` and `max`. The unit and range are shown and announced. `onStep` adds a button on each side, for a number that is often changed by a little: it is told +1 or -1, and the page decides what that makes. |
| `SearchField` | What to look for, with a magnifier. Search as the person types, after a short pause, and on Enter, so it needs no button. Use `aria-label` where the group's title already says what is searched. |
| `TextArea` | Longer text |
| `Composer` | A message to send: a field that grows with its text, tools under it and Send. Enter sends, Shift+Enter starts a new line, and Enter while a word is being composed (an input method) sends nothing. `label` is its accessible name; `to` is a row over the field that names who the message goes to, with the control that changes it at its end (leave it out where the recipient never changes), and `dense` makes the surface two rows for a short window: that row shares its line with the tools, the send button stands beside the field, and the hint isn't drawn; `tools` go at the left of its foot (a `Menu` of prompts); `action` puts a name on the send button, for a page where something else can be done with the text, and `beside` is the button for that, before it: Enter never does it; `status` is the line under it for how the last message stands or why nothing can be sent; `disabled` and `busy` close it; `held` keeps the field open for typing and sends nothing, for a page that can't send just now and will again (say why in `status`). A key that is held down, repeating, never sends (`enterSends` in `web/src/ui/press-state.ts`): only a new press of Enter does. `subject` says who the message goes to now: the send button is an `IconButton` that follows its press, so a press that began for one recipient sends nothing once the page shows another. The page owns the text (`value`, `onChange`), so a draft can be kept. |
| `Field` | The frame for anything else: label, help and an error linked by `aria-describedby` |
| `FieldMessage` | A line under a field or control: `danger` (error), `warning` or `info`, each with its icon. Errors and warnings are announced politely; `urgent` announces at once, for input that blocks the next step. |

A field with no component of its own (in a page not yet moved over) still takes `className="ui-input"`.

Settings draws its fields without a frame. Everything inside `ui-soft-fields`, which the Settings page sets, has a soft
fill and one line under it. The line alone has 3:1 contrast with the page, so an empty field can still be found. Don't
remove it. A number field belongs on a surface: on `--color-bg-canvas` its line falls just below 3:1 with its fill. A `NumberField` has a stronger fill and value, with its
unit inside. Windows high contrast draws the whole edge. Focus, an error and a disabled field keep their own look.

### Layout

| Component | Use |
| --- | --- |
| `SettingsGroup` | A titled section of a page: uppercase title, one-line help, then its rows. `tone="warning"` when the section needs attention. `about` puts a longer explanation behind a mark after the title. Keep a cost, a risk or a blocker visible in the section instead. |
| `SettingRow` | One setting: label and help on the left, its control on the right. `stack` puts the control below. |
| `NavRow` | A row that opens a subpage or dialog, with a one-line summary. Set `opensDialog` for dialogs. |
| `Card` | A provider or launched session with `mark`, `title` and `status`. [Agent settings](agent-settings.md) uses a shared profile and keeps existing control groups under Integration details. |
| `Picker` | A compact choice with icons, optional descriptions and automatic search above four options. Supply a unique stable ID per option, an accessible label, a visible label and the selected ID. Arrow keys, Home and End navigate. Enter chooses and Escape returns focus. |
| `CardSection`, `CardHelp` | A part of a card under a rule, and a card's help line |
| `Disclosure` | More on request. `meta` shows the current value after the title (6 turns · 30 min total). `section` makes the title a heading within a card or group. `chevron="end"` puts the arrow after the title, for a line that reads as a sentence and opens to its details (a message's delivery, a background task). |
| `DisclosureRow` | A row among a group's rows that opens in place, with the size and chevron of a `NavRow`. `meta` is its short current value (a count, a state), with `tone="warning"` when there is something to look at. Use `Disclosure` inside a card or a form. |
| `Footnote` | A page's closing note; `intro` for its opening line |
| `EmptyState` | A list with nothing in it, with an optional action |
| `Dialog` | A form or details the page opens over itself, for something done now and then (start a run, a leader's details). A native modal dialog: focus stays inside, Escape, the Close button and a press outside close it, and focus returns to what opened it. `title` is its heading; `wide` for a table or a long form; `side` or `side="right"` opens a right drawer, `side="left"` a left drawer. Use `footer` for actions. Use `initialFocus` and `returnFocus` when the natural first control and opener are unsuitable. `panel` provides the complete contents including an accessible close action. A responsive pane may stay mounted using `docked` while inline and `suspended` while Settings takes focus. An ordinary closed dialog unmounts. A second native dialog opened from inside one is drawn over it by the browser. |
| `ListRow` | One row of a navigation or filter list: `mark`, `label`, a `help` line and something at its `end` (a count, an icon button). With `onSelect` the row is a button that says whether it is `selected`; what is in `end` stays a separate control. |
| `ListRow level` | In hierarchical navigation, use `section` for the top level and `group` for its tinted subheadings. Both use 14 px semibold labels. Use `item` for compact children with a status mark and an accent on selection. Keep the disclosure button separate from selection. |

Wrap a page in `<div className="ui-page">` so its notices and closing space follow the page rules. Layout classes
for what has no component of its own:

| Class | Use |
| --- | --- |
| `ui-stack` | Blocks one under another, `--space-3` apart |
| `ui-form-row` | Fields side by side that wrap on a narrow window, the action aligned with their inputs |
| `ui-form-grid` | Several short fields (numbers) in as many columns as fit |
| `ui-field` | A `<label>` around a native field, when no field component fits: the label text above the field |
| `ui-field--code` | On a `TextField` that takes a short code: monospace, and as wide as the code |
| `ui-soft-fields` | Around fields: no frame (see [Fields](#fields)) |
| `ui-soft-actions` | Around buttons: ordinary and destructive ones are a fill instead of an outline. Primary and quiet buttons are unchanged |
| `ui-fieldset`, `ui-legend` | A group of related controls under a small heading |
| `ui-group-help` | A section's explanatory line, also for a paragraph inside a section |

### Status

| Component | Use |
| --- | --- |
| `Notice` | Information (`info`), progress (`neutral`), success, warning or error (`danger`), with its icon, an optional title and actions. `danger` is announced as an alert, the others as status. Use `live={false}` for one that is part of the page rather than a response. |
| `Badge` | A short state in a card's head (Needs attention, Session open, Ended). `icon` adds the tone's icon. |
| `StatusList`, `StatusItem` | An agent's states as label and value, each with a `StatusDot`. Keep the value to a few words: a long one is cut to one line, and `wrap` shows it in full for anything the owner confirms, with at least 5rem for the value beside a long label. `note` adds a sentence under the line that wraps, for why a state is what it is. |
| `Identity` | An agent or session: logo, title and metadata |
| `Avatar` | An agent's mark in a list or beside what it said. `presence` adds a dot for a session's state (`running`, `open`, `closed`, `unknown`), always with the state in words nearby. `size`: `sm`, `md` (default), `lg`. |
| `ProgressBar` | How much of a known total is done or used, with `label` as its accessible name. `tone="warning"` or `"danger"` when the amount itself is the concern (a limit nearly reached). `segments` divides it, for a total of a few dozen things that are counted one by one (a run's turns). |
| `ProgressRing` | The same, in the space of an icon, as a row's mark. The row says the numbers in words. |

Warnings are restrained. A card that needs attention shows one `Badge` in its head and one `Notice` saying what to
do. A state that is fine shows no warning colour at all.

### An agent's words

Agents write Markdown. Every view that shows an agent's words draws them with one renderer, `web/src/markdown.tsx`, so an answer looks the same in Team, the Workbench and Messages, whichever provider wrote it. Don't show an agent's text in a plain `<p>` or `<pre>`, and don't write a second renderer.

| Component | Use |
| --- | --- |
| `Markdown` | An answer, a message, a plan or a task's objective, whole |
| `FoldedMarkdown` | An answer in a feed where other things follow it: shown to a height, with "Show more". All of it stays in the page: a screen reader reads it whole, and the Tab key reaching the hidden part opens it. |
| `MarkdownLine` | A short text inside a sentence of the page's own (a report's summary, a reason, a note): its bold, code and links, and no blocks |
| `Fold` (`rich/Fold.tsx`) | The same folding for something that isn't Markdown, such as a long message of the owner's |

It draws headings (an answer's first level is the page's third), nested and numbered lists, task lists, tables, quotes, rules, footnotes, links, bold, italics, strikethrough, inline code, code blocks with their language's colours and Copy, and two kinds of picture:

- **A `mermaid` block** is drawn as a diagram, with "Show code", "Open larger" and Copy. It is read by Mermaid 13, in the page's own colours.
- **A `chart` block** is drawn as a chart, with "Show data" (all its values as a table), "Show code" and Copy. It is JSON in Chart.js's shape, or flat:

  ```json
  { "type": "bar", "title": "Failed payments per day", "unit": "", "labels": ["Mon", "Tue"],
    "series": [{ "name": "Before", "values": [38, 41] }, { "name": "After", "values": [12, null] }] }
  ```

  `type` is `bar`, `line`, `area` or `pie`; `stacked` and `horizontal` (bars) are optional; `null` is a missing value. Values are said exactly as given. A chart that would mislead is refused: two scales, mixed kinds, a pie with a missing or negative value, a number with more digits than the page can keep, more than 8 series.

A block that can't be drawn is shown as code with the reason. One whose end isn't written yet is code until it is complete.

What an agent writes is only ever text on the page:

- The text is read into a tree and drawn as React elements. No HTML string is made from it, and HTML in it is shown as typed (a `<br>` is a line break).
- Nothing is loaded. A picture's address is shown as a link: loading it would tell that address the owner reads this, and the app sends its key with requests to its own engine.
- A link opens a web page (`http`, `https`) in the browser, and shows its address on hover. Any other target is written out beside its words and isn't a link.
- A diagram is made in a worker, with a time limit, and shown as an image, in which nothing runs.
- Nothing it says is left out unseen: a link's title, a definition nothing uses, and the words after a block's language are shown too.
- Text beyond the reader's limits (100,000 characters, 4,000 lines, thousands of loose marks in one paragraph) is shown as written.

Some text stays exactly as written, because the owner decides on it to the letter: a command or file change that waits for approval, a held message, a tool's output, and what the owner typed. A plan that waits for approval is drawn, with its text to the letter under "Exactly as written": a view where the owner approves an agent's text always has both.

Its styles are in `web/src/rich/rich.css`. A view sets the size of the text around an answer; it doesn't restyle the answer's parts. The colours of code and of a chart's series are there too, once for each theme. `test/rich-text.test.ts` checks their contrast, and draws `experiments/rich-text/*.md`, which have one of everything.

## Exceptions

- **Switch knob.** A switch's knob is white while off in both themes, as Windows draws it, so `--switch-knob` is a
  literal colour in `tokens.css`. When on, the knob takes `--color-accent-on`.
- **The top bar** keeps its own icon buttons (`.icon-button` in `TopBar.tsx`). It is outside this change. Its
  owner moves it to `IconButton` when it is next redesigned.
- **The Settings section list** is a tablist that Settings draws itself (`role="tab"`). It is the only button a
  Settings page draws without `./ui`.
- **Native radio buttons.** Project Trusted's Manual and Project Trusted choice is a native radio group, drawn by
  `RadioChoices`. Provider questions that must start unanswered keep their native radio groups and use the shared `ui-checkbox` label. Multiple answers use `Checkbox`.
- **Markdown task lists.** Their native checkboxes are disabled and read-only. They display the author's words.
- **Component dimensions.** A control's own size stays in its rule: the switch track (38×22) and knob (16), the
  badge height (18) and icon (12), the status dot (7), a number field's width (88, or 176 without a frame), a code field's width (168), a copy field's label (96),
  the tooltip's widest line (280), a dialog's widths (520, 760 wide, 560 as a drawer) and tallest (86vh), a menu's
  widths (220 to 360) and tallest list (60vh), a composer's tallest field (240), an avatar (24, 32, 36) with its
  presence dot (9), a list row's least height (36), a progress bar's height (6) and a progress ring (20). Spacing,
  type, radius, borders, colour and timing always come from tokens.

## Adoption

For every Settings migration, follow the [Settings design standard](design-system.md#settings-design-standard)
for page layout, scope, ownership, guarded navigation and the evidence to include in review.

Settings composes `./ui` for Appearance, Conversations, [floating notifications](notification-design.md), Browser access, Agents, Usage & Billing, Capabilities, Messaging and
Knowledge (enrollment, Shared Memory, Project Trusted, owner records, evidence search, Claude tasks and
observations). A few older Messaging and Knowledge class names that markup still uses (`ms-field`, `ms-help`,
`ms-id`, `ms-empty`, `ms-actions`, `ms-page`, `ms-input`) are written in the same selector as their `ui-*` rule
in `ui.css`, so no style is written twice. Aliases that no file uses any more were removed.

Keep one entry per section in `web/src/settings-routes.ts`. The rail, compact tab and Browse all use that same list.
Use public labels and aliases only. Searching never fetches account data. The selection, Back and Close must all respect
the existing editor guards. Limits and retention have separate drafts. Capture and test the pilot after building the web app
with `node experiments/ui-components/capture.mjs --preferences-only --out dist/preferences`.
For comparison only, add `--preferences-baseline --web <older-build> --label before`.

These files still use older control classes. `test/ui-components.test.ts` holds them to this list, so it can
only shrink. The test counts references per file, including in files that already use a class. It also counts
native buttons, inputs, text areas, selects and disclosures in every TSX directory outside `web/src/ui/`.
Reduce the corresponding count when migrating a control. Keep the keyboard behavior of the exceptions above.

| Class | Files | Moves to | Owner |
| --- | --- | --- | --- |
| `wb-btn` | `ImportGrouping.tsx`, `TaskForms.tsx`, `Workbench.tsx`, `WorkstreamActivity.tsx`, `Workstreams.tsx` | `Button` or `IconButton` for actions. Retain composite row semantics. | Workbench and task forms |
| `set-button` | `Workbench.tsx`, `Messages.tsx`, `TaskCard.tsx`, `BoardOffers.tsx`, `BoardGuidelines.tsx`, `OperationApprovals.tsx` | `Button size="sm"` | Workbench redesign and Remove Old UI workstreams |
| `ms-input` | `BoardOffers.tsx` | `className="ui-input"` or a field component | Remove Old UI workstream |
| `icon-button` | `TopBar.tsx` | `IconButton` | Top bar (see Exceptions) |

When a file moves over, remove it from the test's list and from this table in the same change.

The Workbench list, reorder and role controls share keyboard handlers with their rows. Move each family
when changing that workflow, and test the row action separately from nested actions. Retain the immediate
confirmation and pending behavior of remaining offer, approval and task actions when converting them.
The provider question form retains native radio grouping and uses the multiline option layout for
wrapping labels. Statistics uses a native select through `Select` for its date range, with `ChoiceList` for
the measures and `Segmented` for chart or table. The old `segmented` class is retired.

## Adding a component or variant

1. Check that no component or variant here fits. Most needs are covered by an existing variant, `size`, `tone` or
   `Disclosure`.
2. Add it to `web/src/ui/`, styled in `ui.css` with tokens and colour roles only. Give it a keyboard path, a
   visible focus outline, a disabled and, if it acts, a busy state, and an accessible name.
3. Export it from `index.ts` and document it in this guide: when to use it and its variants.
4. Add a token only when a value has a purpose that the existing tokens don't cover. Document it here too.

## Review checklist

For Settings and its replacement management views, include the [Settings review checklist](design-system.md#settings-review-checklist).

Every change to the interface is reviewed with screenshots:

1. `npm run build:web`, then
   `node experiments/ui-components/capture.mjs --label after --checks --out <folder> [--electron <electron.exe>]`.
   This uses a private engine with synthetic data and writes every Settings page in light and dark, wide
   (1100px) and narrow (600px). It also writes the whole Agents page, Shared Memory with the Project Trusted
   editor, and each page refresh's tooltip and failure notice. The window signs in as the desktop app does, so
   The private renderer intercepts billing writes to exercise Save and refusal without sending any to the engine. On Agents and Usage & Billing the checks confirm that:
   - the refresh sits right before Close, and the page has no other refresh button;
   - a draft (a typed workspace, an unsaved billing change) survives both a refresh and a failed one;
   - a failed refresh shows its notice, and the next refresh that succeeds clears it;
   - Tab reaches the refresh and shows its tooltip;
   - Escape closes the tooltip before the dialog.

   On every page they also confirm that nothing is wider than its panel. Paths under your profile and temporary
   folder are masked.
2. Build the base revision into another folder (`--outDir`) and capture it with `--web <folder> --label before`.
   Compare the two sets side by side.
3. Check keyboard use by hand: Tab order, focus outline, arrow keys in segmented and choice lists, Escape.
4. A reviewer who didn't write the change approves the screenshots and the code.

### Cross-page checks

Run `npm run test:interface` for the Windows CI smoke test. It builds the page, opens an offscreen window
in a temporary profile and uses only the private preview engine. Review the pictures in `dist/interface`.
It checks decision contrast, wrapping, Markdown, keyboard traversal and return, and preserved drafts and
panel sizes. It includes both themes, 320 CSS pixels and page zoom through 200%. It does not change the
Windows display scale. The 160 CSS pixel minimum for a reply is a regression threshold for these fixtures.

When changing the shared primitives, also run the Settings checks above. Exercise the Workbench drawers
with a nested dialog, keyboard and backdrop. Verify both the selected cue and the focus ring in forced
colors. Check that long session names stay distinguishable in the rail and results after filtering. For
short Team rooms, use the [Team checks](team.md). Review with a screen reader and native Windows display
scaling before release. A screenshot alone cannot show where keyboard focus goes on dismissal.

The screenshots from introducing this system are in `docs/screenshots/settings-agents-*`, `settings-billing-*` and
`settings-knowledge-*`, before and after.
