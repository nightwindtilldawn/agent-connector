# Agent Connector — UI Color & Theme Specification

**Status:** Proposed v1.0 · **Scope:** Application-wide desktop UI · **Themes:** Light, Dark, System

This document defines the shared color contract for Agent Connector. It applies to the Workbench, Sessions, Messages, Details, Plan limits, Statistics, Settings, toolbar, waiting strip, menus and dialogs, as well as future agent integrations. It is a proposed design specification, not a report of the current implementation. Existing behavior and milestone acceptance criteria remain authoritative for functional semantics.

> **Implementation status:** the tokens in §2 are defined once per theme in `web/src/styles.css` (in the existing
> `:root` / `data-theme` / `prefers-color-scheme` blocks) and checked by `test/theme-contrast.test.ts`.
> **Settings** uses them, and so does the top bar: its buttons, rings, percentages, notices ("2 waiting", hook problems), tooltips and
> details. Every indicator shows what's remaining. An ordinary limit and a balance draw in `accent-fill` with an
> `fg-primary` percentage. `warning-fg` and `danger-fg` appear only from the limit levels the strip already defines
> (70% and 90% used, which is 30% and 10% remaining). Money has no threshold, so a balance never turns to a warning
> color. Nothing measured is a dashed `border-control` ring with an `fg-secondary` "—". The bar's surface is still `--panel`, shared with the sidebar and the
> Windows caption buttons, and moves to `bg-sidebar` with them. The other screens still use the older variables and
> move over separately.

## 1. Design principles

- Use quiet, neutral surfaces with subtle separation; reserve saturated color for meaningful states and actions. Avoid pure black/white as the default canvas.
- Keep one application accent (blue). Agent/provider brand colors are a separate identity layer and must never define delivery state, selection, or application focus.
- Maintain equivalent hierarchy, interaction states and functionality in both themes. Light mode is not a mechanical inversion of dark mode.
- Prefer semantic tokens to literal color values. A component requests a role, not a theme-specific HEX value.
- Use readable, opaque foregrounds. Do not dim entire message rows or informative text with opacity. Color must never be the only way to convey meaning.

## 2. Canonical semantic tokens

The following proposed values are the single source of truth for the palette. The names are CSS-compatible role names; an implementation may map them to its existing token naming scheme, provided all roles remain consistent. All colors are sRGB.

| Token (`--color-…`) | Light | Dark | Intended use |
|---|---|---|---|
| `bg-canvas` | `#F8F9FB` | `#181818` | Main content / page canvas |
| `bg-sidebar` | `#F1F3F5` | `#202020` | Sessions sidebar and navigation |
| `bg-surface` | `#FFFFFF` | `#202020` | Inspector, controls, cards where needed |
| `bg-raised` | `#FFFFFF` | `#292929` | Menus, popovers, dialogs; pair with border/elevation |
| `bg-inset` | `#EEF0F3` | `#141414` | Code blocks and recessed surfaces |
| `bg-hover` | `#E8EBEF` | `#292929` | Neutral interactive hover |
| `bg-pressed` | `#DDE2E8` | `#333333` | Neutral pressed state |
| `bg-selected` | `#E4ECFC` | `#2C3545` | Selected row, tab, or session |
| `bg-selected-hover` | `#DCE7FB` | `#333F52` | Selected row under pointer |
| `bg-disabled` | `#E9EBEF` | `#292929` | Disabled controls |
| `fg-primary` | `#202124` | `#E4E4E7` | Message content, titles, normal text |
| `fg-secondary` | `#4B5563` | `#B5B5BF` | Supporting text, session context |
| `fg-muted` | `#596273` | `#ABABB4` | Timestamps, metadata, placeholder text |
| `fg-disabled` | `#969CA6` | `#74747C` | Disabled content only; not informational labels |
| `border-subtle` | `#E1E4E9` | `#343434` | Nonessential separators and panel dividers |
| `border-control` | `#77808D` | `#92929B` | Boundary needed to identify a control |
| `border-strong` | `#657180` | `#A3A3AD` | Strong boundaries, drag handles when active |
| `accent-fg` | `#2456B7` | `#91B3FA` | Links and selected text where appropriate |
| `accent-fill` | `#285BC2` | `#7298ED` | Primary button, progress, selected marker |
| `accent-hover` | `#214EA9` | `#86A8F3` | Primary button hover |
| `accent-pressed` | `#1D438F` | `#648AE0` | Primary button pressed |
| `accent-on` | `#FFFFFF` | `#111827` | Foreground on accent fill/hover/pressed |
| `focus-ring` | `#2456B7` | `#91B3FA` | Keyboard focus outline |
| `success-fg` | `#226746` | `#7CC6A0` | Success text/icon |
| `success-bg` | `#E5F3EB` | `#20372D` | Success tint |
| `warning-fg` | `#83520D` | `#F0C477` | Warning / approval required text/icon |
| `warning-bg` | `#FFF1D8` | `#3A2E1C` | Warning tint |
| `danger-fg` | `#B42332` | `#F2A3AA` | Failure/destructive text/icon |
| `danger-bg` | `#FCE8EB` | `#3D2429` | Failure tint |
| `danger-fill` | `#B42332` | `#B8424B` | Confirmed destructive button |
| `danger-hover` | `#9F1E2B` | `#AE3942` | Destructive button hover |
| `danger-pressed` | `#8A1925` | `#A3323B` | Destructive button pressed |
| `danger-on` | `#FFFFFF` | `#FFFFFF` | Foreground on destructive button |
| `info-fg` | `#2456B7` | `#91B3FA` | Informational text/icon |
| `info-bg` | `#E7EFFD` | `#28354B` | Informational tint |
| `overlay` | `rgba(17, 24, 39, 0.36)` | `rgba(0, 0, 0, 0.56)` | Modal scrim; not a text surface |

Do not use `border-subtle` to identify an otherwise invisible input or interactive control. It is deliberately low contrast. `fg-disabled` is reserved for genuinely unavailable controls, never for readable metadata. Neutral surfaces can share a value when their layout already separates them; do not introduce cards or extra borders merely to create contrast.

## 3. Component mappings

| Component | Background | Foreground / state |
|---|---|---|
| App canvas and Messages | `bg-canvas` | `fg-primary` |
| Sessions sidebar / toolbar | `bg-sidebar` | `fg-primary`, `fg-secondary` |
| Details inspector | `bg-surface` | `fg-primary`, `fg-secondary` |
| Menu, popover, tooltip, dialog | `bg-raised` | `fg-primary`; appropriate boundary/elevation |
| Message preview | Inherit row | `fg-primary` or `fg-secondary` |
| Session context / timestamps | Inherit row | `fg-secondary` / `fg-muted` |
| Unselected list row | Inherit parent | `fg-primary`; `bg-hover` on hover |
| Selected list row | `bg-selected` | `fg-primary`; `accent-fill` selection marker |
| Selected + hovered row | `bg-selected-hover` | Preserve selection marker |
| Keyboard focus | Inherit current state | `focus-ring`, distinct from selection |
| Inputs / dropdowns | `bg-surface` | `fg-primary`; `border-control` if needed for identification |
| Secondary button | `bg-surface` or inherited | `fg-primary`; neutral hover/pressed; visible boundary when needed |
| Primary button | `accent-fill` | `accent-on`; accent hover/pressed tokens |
| Destructive button (committed action) | `danger-fill` | `danger-on`; danger hover/pressed tokens |
| Destructive secondary action | Inherit | `danger-fg`; `danger-bg` on hover |
| Disabled control | `bg-disabled` | `fg-disabled`; no interactive hover |
| Code block / technical evidence | `bg-inset` | `fg-primary`; theme-aware syntax colors |
| Links | Inherit | `accent-fg`; underline or equivalent non-color affordance |
| Progress / budget usage | `bg-pressed` track | `accent-fill`; visible numeric usage label |
| Decorative separators | Inherit | `border-subtle` |

For icon-only controls, provide an accessible name and a tooltip. Focus rings should be visible (recommended 2 CSS px), not clipped, and separated from solid button fills by an offset exposing the adjacent surface. Selected rows keep their marker when hovered or focused. On a disabled selected item, preserve selection context while clearly indicating the unavailable action.

## 4. Delivery, approval and runtime states

Use the mappings below only where the corresponding state exists in the application model. The UI must never create new protocol states or reinterpret transport evidence just to match this palette.

| Meaning | Foreground | Optional tint | Non-color cue |
|---|---|---|---|
| Delivered / routine successful delivery | `fg-muted` | None | Check icon + existing status label |
| Success requiring confirmation | `success-fg` | `success-bg` | Check + label |
| Queued / pending | `fg-secondary` | None | Clock + label |
| Sending / processing | `info-fg` | `info-bg` | Progress indicator + label |
| Awaiting approval / action required | `warning-fg` | `warning-bg` | Approval or warning icon + label |
| Failed / blocked by an error | `danger-fg` | `danger-bg` | Error icon + reason or retry affordance |
| Stopped / cancelled / inactive | `fg-secondary` | None | Stop/inactive icon + exact status label |
| Informational / unknown runtime evidence | `info-fg` or `fg-secondary` | `info-bg` when useful | Info icon + explicit evidence/unknown label |

Rules:
- Routine delivery should be easy to scan, not a wall of green badges. Use stronger success styling only when relevant.
- Use warning for actionable attention, danger for errors and destructive intent, blue for information/selection. Do not imply pending or unknown means failed.
- “Delivered” must retain its existing transport/runtime meaning; do not imply that an agent has read, accepted or completed a task unless separate evidence supports it.
- Approval, failure, retry, and exchange controls retain the existing authorization and confirmation behavior. Color is presentation only.
- Status tint backgrounds are optional; reserve them for compact badges or notices. Do not tint the entire message row by default.

## 5. Agent identity, usage and statistics

- Preserve provider logos and approved brand assets. Use a light/dark asset variant where available; do not arbitrarily recolor a logo to indicate status.
- New agents must be supported via the existing provider registry/asset mechanism (or an equivalent shared mapping), without adding theme-specific branches to every component. Unknown providers use a neutral fallback icon and a visible name.
- Do not use brand green to imply a healthy connection or brand orange to imply a warning. Use the semantic status tokens and accessible labels instead.
- Provider usage, balance, cost and limits are distinct concepts. Normal numeric values use `fg-primary` or `fg-secondary`. Warning and danger colors are applied only when the underlying metric has a defined, meaningful threshold; no new threshold is specified here. Unknown or stale values are labeled as such. Do not assume a high or low percentage has the same meaning for every provider.
- Statistics should use neutral axes and grid lines (`fg-muted`, `border-subtle`), theme-aware labels, and a single accent for a single primary series. For multiple series, use an independently defined, contrast-tested categorical palette plus labels, markers or line styles. Do not cycle through status colors as arbitrary chart categories. Charts and syntax highlighting require their own contrast verification before release; their detailed palettes are intentionally not specified here.

## 6. Theme behavior and implementation contract

Support `system`, `light`, and `dark` preferences; recommend `system` for new installations while preserving existing explicit user preferences. Apply the resolved theme consistently to every app-owned window, popup, portal and overlay. System mode follows OS changes live; explicit modes ignore OS theme changes. Persist the preference using the existing settings mechanism. Resolve it before first paint where supported to avoid a bright flash on startup. Native title bars, menus and dialogs should follow the resolved theme wherever the host platform supports it.

Implementation rules (normative for this proposal):
1. Inspect existing theme infrastructure, tokens, platform constraints and milestone plans before changing code. Extend existing architecture instead of introducing a parallel theming system.
2. Define the palette once per theme. Shared components consume semantic tokens; no hardcoded HEX/RGB in application component styles except documented provider assets, generated graphics or approved exceptions.
3. Apply the same effective theme to portals, native integrations and detached surfaces (including the waiting strip). Set `color-scheme` to match for web-rendered native controls. Provide a fallback for OS/browser high-contrast or forced-colors mode; do not suppress user color overrides globally.
4. Use no global filter/inversion or blanket opacity to implement theme switching. Avoid switching only the main window and leaving dialogs with the previous theme.
5. Preserve behavior, accessibility semantics, data and existing acceptance criteria. This spec does not authorize changes to messaging contracts, exchange limits, delivery semantics, approval policy or backend logic.

### Reference CSS (illustrative integration, complete palette)

For a CSS-based renderer, the following can be mapped to the existing root theme mechanism. A root with `data-theme="light"` or `data-theme="dark"` represents the resolved theme, not the stored `system` preference. Without an explicit theme attribute, the media query provides a system fallback. Do not introduce this exact selector scheme if the existing application already has an equivalent one.

```css
:root, :root[data-theme="light"] {
  color-scheme: light;
  --color-bg-canvas: #F8F9FB;
  --color-bg-sidebar: #F1F3F5;
  --color-bg-surface: #FFFFFF;
  --color-bg-raised: #FFFFFF;
  --color-bg-inset: #EEF0F3;
  --color-bg-hover: #E8EBEF;
  --color-bg-pressed: #DDE2E8;
  --color-bg-selected: #E4ECFC;
  --color-bg-selected-hover: #DCE7FB;
  --color-bg-disabled: #E9EBEF;
  --color-fg-primary: #202124;
  --color-fg-secondary: #4B5563;
  --color-fg-muted: #596273;
  --color-fg-disabled: #969CA6;
  --color-border-subtle: #E1E4E9;
  --color-border-control: #77808D;
  --color-border-strong: #657180;
  --color-accent-fg: #2456B7;
  --color-accent-fill: #285BC2;
  --color-accent-hover: #214EA9;
  --color-accent-pressed: #1D438F;
  --color-accent-on: #FFFFFF;
  --color-focus-ring: #2456B7;
  --color-success-fg: #226746;
  --color-success-bg: #E5F3EB;
  --color-warning-fg: #83520D;
  --color-warning-bg: #FFF1D8;
  --color-danger-fg: #B42332;
  --color-danger-bg: #FCE8EB;
  --color-danger-fill: #B42332;
  --color-danger-hover: #9F1E2B;
  --color-danger-pressed: #8A1925;
  --color-danger-on: #FFFFFF;
  --color-info-fg: #2456B7;
  --color-info-bg: #E7EFFD;
  --color-overlay: rgba(17, 24, 39, 0.36);
}

:root[data-theme="dark"] {
  color-scheme: dark;
  --color-bg-canvas: #181818;
  --color-bg-sidebar: #202020;
  --color-bg-surface: #202020;
  --color-bg-raised: #292929;
  --color-bg-inset: #141414;
  --color-bg-hover: #292929;
  --color-bg-pressed: #333333;
  --color-bg-selected: #2C3545;
  --color-bg-selected-hover: #333F52;
  --color-bg-disabled: #292929;
  --color-fg-primary: #E4E4E7;
  --color-fg-secondary: #B5B5BF;
  --color-fg-muted: #ABABB4;
  --color-fg-disabled: #74747C;
  --color-border-subtle: #343434;
  --color-border-control: #92929B;
  --color-border-strong: #A3A3AD;
  --color-accent-fg: #91B3FA;
  --color-accent-fill: #7298ED;
  --color-accent-hover: #86A8F3;
  --color-accent-pressed: #648AE0;
  --color-accent-on: #111827;
  --color-focus-ring: #91B3FA;
  --color-success-fg: #7CC6A0;
  --color-success-bg: #20372D;
  --color-warning-fg: #F0C477;
  --color-warning-bg: #3A2E1C;
  --color-danger-fg: #F2A3AA;
  --color-danger-bg: #3D2429;
  --color-danger-fill: #B8424B;
  --color-danger-hover: #AE3942;
  --color-danger-pressed: #A3323B;
  --color-danger-on: #FFFFFF;
  --color-info-fg: #91B3FA;
  --color-info-bg: #28354B;
  --color-overlay: rgba(0, 0, 0, 0.56);
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme]) {
    color-scheme: dark;
    --color-bg-canvas: #181818;
    --color-bg-sidebar: #202020;
    --color-bg-surface: #202020;
    --color-bg-raised: #292929;
    --color-bg-inset: #141414;
    --color-bg-hover: #292929;
    --color-bg-pressed: #333333;
    --color-bg-selected: #2C3545;
    --color-bg-selected-hover: #333F52;
    --color-bg-disabled: #292929;
    --color-fg-primary: #E4E4E7;
    --color-fg-secondary: #B5B5BF;
    --color-fg-muted: #ABABB4;
    --color-fg-disabled: #74747C;
    --color-border-subtle: #343434;
    --color-border-control: #92929B;
    --color-border-strong: #A3A3AD;
    --color-accent-fg: #91B3FA;
    --color-accent-fill: #7298ED;
    --color-accent-hover: #86A8F3;
    --color-accent-pressed: #648AE0;
    --color-accent-on: #111827;
    --color-focus-ring: #91B3FA;
    --color-success-fg: #7CC6A0;
    --color-success-bg: #20372D;
    --color-warning-fg: #F0C477;
    --color-warning-bg: #3A2E1C;
    --color-danger-fg: #F2A3AA;
    --color-danger-bg: #3D2429;
    --color-danger-fill: #B8424B;
    --color-danger-hover: #AE3942;
    --color-danger-pressed: #A3323B;
    --color-danger-on: #FFFFFF;
    --color-info-fg: #91B3FA;
    --color-info-bg: #28354B;
    --color-overlay: rgba(0, 0, 0, 0.56);
  }
}

/* Example: use semantic roles, not raw values, in components. */
.message-row { color: var(--color-fg-primary); }
.message-row:hover { background: var(--color-bg-hover); }
.message-row[aria-selected="true"] {
  background: var(--color-bg-selected);
  box-shadow: inset 3px 0 var(--color-accent-fill);
}
.message-row[aria-selected="true"]:hover {
  background: var(--color-bg-selected-hover);
}
.message-row:focus-visible {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: -2px;
}
.message-row .timestamp { color: var(--color-fg-muted); }
```

Use the appropriate selection semantics for the actual component role; `aria-selected` here assumes a selectable widget that supports that attribute. In forced-colors mode, provide a visible selection marker using system colors or a border rather than depending on box-shadow.

## 7. Accessibility and verification

Adopt WCAG 2.2 AA contrast as an engineering target for the desktop renderer: at least 4.5:1 for ordinary text, 3:1 for qualifying large text, and 3:1 for necessary non-text control/state indicators against adjacent colors. Disabled controls and decorative elements have different requirements; do not use those exceptions for informative content. Test rendered UI rather than assuming tokens alone guarantee conformance.

The proposed opaque palette was checked with the WCAG sRGB relative-luminance formula. Selected results (light/dark ratios, rounded for display; pass decisions use unrounded values):

| Foreground / background | Light | Dark | Target |
|---|---:|---:|---:|
| `fg-primary` / `bg-canvas` | 15.28:1 | 13.99:1 | 4.5:1 |
| `fg-secondary` / `bg-sidebar` | 6.79:1 | 8.01:1 | 4.5:1 |
| `fg-muted` / `bg-selected-hover` | 4.93:1 | 4.67:1 | 4.5:1 |
| `accent-on` / `accent-fill` | 6.24:1 | 6.28:1 | 4.5:1 |
| `accent-on` / `accent-pressed` | 9.33:1 | 5.28:1 | 4.5:1 |
| `danger-on` / `danger-fill` | 6.51:1 | 5.36:1 | 4.5:1 |
| `success-fg` / `success-bg` | 5.93:1 | 6.34:1 | 4.5:1 |
| `warning-fg` / `warning-bg` | 5.92:1 | 8.11:1 | 4.5:1 |
| `danger-fg` / `danger-bg` | 5.54:1 | 7.15:1 | 4.5:1 |
| `info-fg` / `info-bg` | 5.88:1 | 5.90:1 | 4.5:1 |
| `border-control` / `bg-selected-hover` | 3.21:1 | 3.45:1 | 3:1 |
| `focus-ring` / `bg-selected-hover` | 5.46:1 | 5.08:1 | 3:1 |
| `accent-fill` / `bg-selected-hover` | 5.01:1 | 3.76:1 | 3:1 |

All 182 tested role/background combinations passed their assigned threshold (both themes). The checks cover primary, secondary, muted and accent text on normal/interactive surfaces; status colors on their own tints and common surfaces; button labels across fill states; and selected control, focus and accent boundaries. They do **not** certify the complete app, composited colors, custom logos, all possible adjacent surfaces, syntax highlighting, or charts.

### Acceptance checklist

- [ ] All existing screens support both themes with no unreadable or unthemed surfaces.
- [ ] Theme setting persists across restart; system mode tracks OS changes and explicit mode remains stable.
- [ ] Provider logos remain recognizable; no status is communicated by color alone.
- [ ] Verify normal, hover, pressed, selected, focused, disabled, loading, empty, approval, failed and success states in both themes.
- [ ] Check text, input boundaries, focus indicators, selected-state markers and progress indicators on their actual rendered backgrounds, including any overlays.
- [ ] Test long titles, message body, code blocks, tooltips, dialogs, native chrome, Statistics, Settings and detached windows.
- [ ] Validate at common window sizes and Windows scaling (100%, 125%, 150%, 200% where supported); test keyboard navigation and high-contrast/forced-colors behavior where supported.
- [ ] Add or update token contrast tests using the unrounded WCAG contrast ratio; avoid brittle tests coupled to unrelated layout changes.
- [ ] Run existing checks and milestone acceptance tests without weakening them; capture before/after screenshots in light and dark themes.

## 8. Change governance

Treat this document as the shared color contract once approved. New semantic roles should be added centrally with values for both themes, an intended usage, and contrast tests. Changes to existing tokens must be reviewed across affected components, not tuned locally for one screenshot. Document any exceptions, why they are needed, and how accessibility is preserved. If a current milestone requirement conflicts with this proposal, surface the conflict before implementation rather than silently overriding it.

## References

- [Microsoft Fluent 2 — Web Alias Color Tokens](https://fluent2.microsoft.design/color-tokens2/) — role-based foreground/background and interaction-state token architecture.
- [WCAG 2.2](https://www.w3.org/TR/WCAG22/) — contrast targets, non-color cues and focus visibility (especially 1.4.1, 1.4.3, 1.4.11, 2.4.7 and 2.4.11).
- [W3C — Understanding Contrast (Minimum)](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum) — text contrast thresholds and interpretation.

The HEX values and component mappings are original recommendations tailored to Agent Connector, not an official Microsoft palette or a claim of WCAG certification.
