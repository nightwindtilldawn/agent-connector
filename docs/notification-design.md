# Floating notifications

## Design and ownership

One desktop strip window keeps a single stripReads snapshot, coalesced by watchQuery, and a single subscription for changes and domain events. Neither presentation owns a subscription. The existing shortcut still takes its destination from the ordered waiting list even when the window is hidden. Keep waiting.ts responsible for prioritizing and deduplicating requests, activity.ts and finished.ts for secondary activity, and the top bar's ring model for allowance evidence. A read failure keeps the last reading and marks it "Not updated" in every form: an empty or hidden strip would look like nothing waiting. Ask again every 5 seconds, or when the connection is back. Never infer a finish across a disconnected interval, and play no sound for what it brings.

The [Traditional demo](https://connector-inbox-tray-q47w.admirableaudio128.chatgpt.site/#traditional) has a neutral 356 px panel, a 46 px heading, 60 px rows with inset dividers, a paired activity summary and a remaining allowance disclosure. One waiting session can stand alone. More than five get a keyboard-operable expansion. A manual counter stays collapsed until explicitly changed. Keep existing targets in place during interaction and disable vanished destinations. Open only the selected session. Only explicit local finished-list controls can clear local reminders.

The [HUD demo](https://connector-inbox-tray-q47w.admirableaudio128.chatgpt.site/#hud) and [Simple Mode tour](https://github.com/jazzenchen/agent-hud-open/blob/main/docs/videos/simple-mode-tour.webp) show a grip, remaining rings, amber session counts, a unified bell, hover summaries and expanded agent detail. No inline decisions. The desktop uses one interactive window. The detached card and toolbar are separate native hit regions. The space between them is open to the desktop. The curve and caption use a temporary, non-focusable, click-through window beside the bar. It has no engine session, storage access to the Workbench or subscription. Only the two local display files load in its isolated partition. It disappears on movement, hiding, expiration or loss of the renderer and is released after five idle seconds. Respect reduced motion. Treat communication as short-lived context keyed by message and exact session endpoints. Coalesce concurrent pairs and expire old evidence. Never advance a delivery state on a timer, count a message as a request or include message bodies. Render the lifecycle's own words where evidence is weaker than confirmed delivery.

Settings updates the existing address-scoped store with validated additive defaults. Traditional is the fallback. Keep manual choices, drag anchors per style and the existing shortcut. Store display geometry in the desktop profile. Refit to available work area on display changes and clamp all IPC input. Use showInactive on passive updates. No new engine routes, writes, notification service, provider calls or account permissions.

## Verification

Test the built strip against disposable fixtures with isolated storage and a fake stream. Compare the original build at d2f0408f with both styles, including privacy, disconnects, overflow, keyboard focus and changes during activity. Measure native bounds, pointer behavior and resource use separately from renderer assertions. Inspect light and dark examples and high zoom. Validate the Settings peer controls and preserve Settings Search targets. Track independent review and environment limits with the draft.

## Using the two styles

The Traditional strip is the original default. The existing background choice hides it when the Workbench has focus. Any activity also shows it in front of the Workbench. Always visible adds an idle state and a disconnected status. The compact counter opens the list. Working and Finished expand in place. The local finished list has individual and group dismissal. Neither changes a request. The shortcut still follows the current priority even when visible order is temporarily frozen.

Select an agent on the HUD to see its sessions, allowances and recent activity. Select the bell to list only waiting sessions. Escape closes details. Drag from anywhere on the bar, including a session or agent. A primary press becomes a drag after six screen pixels of movement. Releasing a drag never activates the original control. Scrollbars and the HUD's separate detail card keep their usual behavior. Starting a drag on the bar folds an open detail card so the card cannot push the bar away from the pointer. Use arrow keys on the grip to dock with the keyboard.

With edge snapping on, move the pointer to a side to see a vertical layout or to the top or bottom to see a horizontal layout while still holding the button. Moving away keeps the last orientation. Traditional starts as a list and reflows upright session labels into columns where space permits. The HUD respects an explicit Horizontal or Vertical setting. Choose Auto for both directions. Choosing a monitor or corner replaces custom placements. A disconnected screen temporarily falls back to an available work area. Reset returns both styles to their defaults without changing the shortcut.

Privacy hides session names, identifiers and project names. Session ordinals use the same map for the list and for both ends of a communication. The preview switch hides extra context such as tool and folder names. Quiet hours use local time and suppress communication activity and the optional notification sound. Equal start and end times mean all day. The desktop chime is opt-in, for new waiting sessions only, at most once per five seconds. Reset can reveal names again and asks first.

Remaining percentages use the same most restrictive measured limit or balance reference as the top bar. The detail view distinguishes a balance from a limit. A dashed ring represents unavailable data. Percentages do not trigger a provider read. Activity comes from message-event/1 on the existing stream. Accepted, queued and picked up have distinct meanings. Only an observed runtime receipt is called Delivered. This engine has no separate sending event. Flights for accepted and queued messages stop short. Recent activity holds up to 64 events by message ID for 60 seconds in memory and draws up to three simultaneous routes. OS or app reduced motion, forced colors, quiet hours, an open card or an off-screen endpoint suppress the curve. The desktop also omits it if neither side has enough space. The caption follows the preview and privacy controls. Horizontal and vertical layout use the snap direction. Cards open toward free space based on the saved corner, independently of that direction.

## Rehearsal

Run in a development checkout with installed dependencies. The preview bundles the actual components with in-memory storage, simulated destinations and a content policy that disallows network access. It does not register a system shortcut or change desktop settings.

```powershell
npm.cmd run build:web
node experiments/notifications/build.mjs
node experiments/notifications/matched.cjs
node_modules/.bin/electron.cmd experiments/notifications/check.cjs
$env:UI_PREVIEW_NOTIFICATIONS='1'
node experiments/ui-components/capture.mjs --agents-only --label after --out dist/evidence/settings
Remove-Item Env:UI_PREVIEW_NOTIFICATIONS
```

Open `dist/evidence/notifications/demo.html` locally. Choose a session count, change styles, select Message for a synthetic observed event and try the bell. The [native procedure](../experiments/notification-native/README.md) covers real Windows input, scaling and recordings. To compare the earlier Settings layout, repeat the capture with `--label before --web dist/evidence/before` after preserving a build of d2f0408f there.

## Comparison with the public demos

The left column is the original demo. The right column shows the built components with synthetic data. The screenshots use the same CSS scale. The surrounding desktop and simulated activity differ. The matched fixture delays one reading during hover to reproduce the illustrated icon sequence. It also records the regular application order. Provider order and remaining percentages still come from the existing readings.

![Horizontal HUD in both themes](screenshots/notifications/compare-hud.png)

![Traditional strip in both themes](screenshots/notifications/compare-traditional.png)

[Waiting sessions](screenshots/notifications/compare-inbox.png) · [Vertical dock](screenshots/notifications/compare-vertical.png) · [Flight](screenshots/notifications/compare-motion.png)

The normal-size geometry check in `matched.cjs` measures the actual rendered elements in both themes. Widths and heights are in CSS pixels.

| Feature | Reference | Rendered |
| --- | ---: | ---: |
| Three waiting sessions | 356 × 311 | 356 × 311 |
| Heading and row text left edge | 45 | 45 |
| Row height | 60.44 | 60 |
| Six-agent dock | 405 × 66 | 405 × 66 |
| Vertical dock | 66 × 405 | 66 × 405 |
| Ring diameter / pitch | 48 / 53 | 47.9 / 53 |
| Waiting card / gap | 314 × 241 / 12 | 314 × 241 / 12 |

The typography and shades use the app's shared roles. The grip, accurate session names, real request reasons, keyboard navigation and minimize control stay available. A measured message in the flight comparison uses an observed receipt. The demo simulates a sending state. The pictures are from different moments in the curve. The plane has an outline for visibility across desktop backgrounds. The comparison checks geometry separately from visual judgment.

## Acceptance record

- [x] Zero, one, three, five, seven and 52 waiting sessions, overlapping requests, unknown identities, unmeasured allowances and privacy.
- [x] Focused and pressed rows removed, one and five occupied slots replaced, keyboard expansion, shortcut target while disabled, interrupted event stream and reconnection.
- [x] Search, Back focus, reset cancellation, storage failure and delayed cross-window updates. At 1240 px the peer choices measured 355 × 107 each. At 640 px and 200% page zoom both measured 127 × 126.
- [x] Both themes and forced colors. The native harness exercised five Chromium device scales from 100% to 200%, live switching, drag and persisted placement. The fullscreen fixture received four clicks one pixel beyond the toolbar, another through the flight window, and five through empty areas around the open cards. Opening and closing the cards kept the grip stationary. The plane and envelope recordings captured 25 and 26 distinct horizontal positions.
- [x] Isolated performance comparison. Six-second samples on Windows with Electron 45.5.0, using synthetic data. CPU is the process family mean. GPU is the busiest sampled process engine peak. These are short comparisons on one machine.

| Presentation | CPU idle / burst | Private MiB idle / burst | GPU idle / burst |
| --- | --- | --- | --- |
| Previous strip | 0.013% / 0.214% | 194.2 / 197.1 | 0% / 0.142% |
| Traditional | 0.020% / 0.380% | 220.6 / 224.4 | 0% / 0.418% |
| HUD | 0.052% / 1.681% | 263.6 / 274.5 | 0.355% / 3.077% |

The HUD sample includes the additional renderer for the curve, including the five-second grace period after the last animation. Both modes took zero idle snapshot reads. Traditional coalesced 96 burst pairs into 20 reads and HUD coalesced 97 into 19. The previous strip was measured on an earlier run.

The native run used Windows messages on a disposable desktop. Monitor topology and cursor positions were simulated. No physical display unplug, system-wide shortcut registration, audible sound check, exclusive fullscreen game, production restart or live provider was exercised.

## Reading the HUD

Each amber badge and **Needs you** count refers to sessions. Every waiting row has an accent and a text reason, including questions and plans. A session with several requests still appears once. Active and finished sessions remain separate. When live updates would move a target under a pointer, the list temporarily uses a neutral heading and retains the positions until the interaction ends.

The whole finished row highlights on hover. Its primary action opens the session. The × dismisses only the reminder. These are separate keyboard stops. The activity list shows the recorded message status, **From** and **To**, with the provider and session on separate lines. Same-provider endpoints keep full labels. For other pairs, **Full session names** appears only if a label is clipped. Privacy mode keeps the private labels. Each measured limit has its own remaining percentage and reset time when available.

[Grouped sessions](screenshots/notifications/hud-grouped.png) · [Ten waiting sessions](screenshots/notifications/hud-questions.png) · [Recent activity](screenshots/notifications/hud-endpoints.png) · [Dismiss a reminder](screenshots/notifications/hud-dismiss.png)

## Dragging either style

| Traditional before docking | Top or bottom edge |
| --- | --- |
| ![Light list](screenshots/notifications/drag-before-light.png) | ![Light horizontal sessions](screenshots/notifications/drag-across-light.png) |
| ![Dark list](screenshots/notifications/drag-before-dark.png) | ![Dark horizontal sessions](screenshots/notifications/drag-across-dark.png) |

[HUD before dragging](screenshots/notifications/drag-before-hud.png) · [Held against the side](screenshots/notifications/drag-held-hud.png) · [Five sessions held at the top](screenshots/notifications/drag-held-traditional.png) · [Narrow layout at 200%](screenshots/notifications/drag-wrap.png)

The pointer enters the edge zone at 24 device-independent pixels and leaves at 44. At corners a competing edge must be over 10 pixels closer to take over within that zone. Changing window dimensions cannot itself trigger another turn. The desktop owns the cursor, work area, input shape and saved anchors. The renderer reports the edge it drew so a release during reflow can use the final bar size. Position files store each style separately. An interrupted gesture discards the preview.

## Gallery

| Original | Traditional | HUD |
| --- | --- | --- |
| ![Before](screenshots/notifications/before-100-light.png) | ![After](screenshots/notifications/after-100-light.png) | ![Horizontal](screenshots/notifications/after-100-hud-light.png) |
| | ![Dark](screenshots/notifications/traditional-dark.png) | ![Waiting](screenshots/notifications/bell-dark.png) |

[Vertical HUD](screenshots/notifications/after-100-hud-vertical.png)

[Settings before](screenshots/notifications/before-dark-2x.png) · [Settings after](screenshots/notifications/after-dark-2x.png) · [Session activity](screenshots/notifications/messages.png) · [Forced colors strip](screenshots/notifications/contrast-strip.png) · [Forced colors HUD](screenshots/notifications/contrast-hud.png)

[Paper plane recording](screenshots/notifications/after-100-plane.webm) · [Envelope recording](screenshots/notifications/after-100-envelope.webm)
