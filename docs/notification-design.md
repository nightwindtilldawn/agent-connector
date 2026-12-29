# Floating notifications

## Design and ownership

One desktop strip window keeps a single stripReads snapshot, coalesced by watchQuery, and a single subscription for changes and domain events. Neither presentation owns a subscription. The existing shortcut still takes its destination from the ordered waiting list even when the window is hidden. Keep waiting.ts responsible for prioritizing and deduplicating requests, activity.ts and finished.ts for secondary activity, and the top bar's ring model for allowance evidence. A read failure clears stale destinations and readings. Never infer a finish across a disconnected interval.

The [Traditional demo](https://connector-inbox-tray-q47w.admirableaudio128.chatgpt.site/#traditional) has a neutral 356 px panel, a 46 px heading, 60 px rows with inset dividers, a paired activity summary and a remaining allowance disclosure. One waiting session can stand alone. More than five get a keyboard-operable expansion. A manual counter stays collapsed until explicitly changed. Keep existing targets in place during interaction and disable vanished destinations. Open only the selected session. Only explicit local finished-list controls can clear local reminders.

The [HUD demo](https://connector-inbox-tray-q47w.admirableaudio128.chatgpt.site/#hud) and [Simple Mode tour](https://github.com/jazzenchen/agent-hud-open/blob/main/docs/videos/simple-mode-tour.webp) show a grip, remaining rings, amber session counts, a unified bell, hover summaries and expanded agent detail. No inline decisions. Keep flight graphics inside the toolbar hit area, with pointer events disabled, instead of placing a transparent sheet over the desktop. Respect reduced motion. Treat communication as short-lived context keyed by message and exact session endpoints. Coalesce concurrent pairs and expire old evidence. Never advance a delivery state on a timer, count a message as a request or include message bodies. Render the lifecycle's own words where evidence is weaker than confirmed delivery.

Settings updates the existing address-scoped store with validated additive defaults. Traditional is the fallback. Keep manual choices, drag anchors per style and the existing shortcut. Store display geometry in the desktop profile. Refit to available work area on display changes and clamp all IPC input. Use showInactive on passive updates. No new engine routes, writes, notification service, provider calls or account permissions.

## Verification plan

Use the built strip against disposable fixtures with isolated storage and a fake stream. Compare the original build at d2f0408f with both styles, including privacy, disconnects, overflow, keyboard focus and changes during activity. Measure native bounds, pointer behavior and resource use separately from renderer assertions. Inspect light and dark examples and high zoom. Validate the Settings peer controls and preserve Settings Search targets. Track independent review and environment limits with the draft.
