# Floating notifications on Windows

Run in an isolated checkout after building the web app. Supply Electron 45.5.0 from the project dependencies. The baseline should point to a preserved web build of main at `d2f0408f`. Each run writes captures and machine-readable results to `dist/evidence/native`. Use `--out` to keep another run, or `--scale 1` for only the full workflow at 100%.

```powershell
node experiments/notification-native/run.mjs --before --web dist/evidence/before --perf
node experiments/notification-native/run.mjs --web dist/web --perf
```

## Scope

- The launcher creates one private, non-input desktop per scale. There is no desktop switch, global input injection, screen capture, cursor movement or change to display settings. The probe checks both its own desktop and the Electron window's desktop and process before sending mouse messages. It stops if a pressed point belongs to another window.
- Each child uses a fresh profile. The HTTP protocol is handled in memory. There is no listener, app engine, account, provider, global shortcut registration or external navigation. The two windows are the real built strip with the desktop preload and a blank same-origin Workbench stand-in that writes settings and records test clicks. The candidate uses the production notification window options and controller. The baseline loads the earlier renderer using the same preload, old nonfocusable options, fixed corner and 40% room rule in the harness.
- The matrix sets Chromium's device scale factor to 100%, 125%, 150%, 175% and 200% in separate Windows processes. Each run checks the reported device pixel ratio, native client hit tests and actual click delivery. It records the Windows window rectangle followed by the client rectangle in physical pixels. Passive appearances and updates must not take focus. Explicit interaction can focus the new panel. Two drags test renderer pointer capture through the preload and main controller. Only the cursor coordinate supplied to the controller is simulated. The harness recreates the controller from the saved file and tests returning to the saved Traditional position.
- At 100%, it also captures a 320 CSS px allowance for the panel and 200% page zoom separately. A virtual pair of work areas inside the test desktop exercises monitor removal and recovery. The window and coordinate transforms are native. The display topology is simulated. There is no physical monitor unplug or OS scaling change.
- Scenarios include zero, one, five, seven and 53 waiting sessions, two requests from one session, a second session using the same provider, unknown identity, unavailable usage, a pressed row that disappears, a failed read, a dropped and reconnected EventSource, the shortcut destination while disabled, a live style switch and both dock orientations. A native fullscreen fixture must receive four clicks one pixel beyond each edge of the HUD during a flight. A minimized Workbench must leave the active HUD visible. The initial default Windows resize frame intercepted eight pixels beyond the left edge. Disabling that frame fixed the adjacent-click check.
- Both WebM clips are captured directly from the production strip while synthetic observed events travel between sessions. Each clip contains the strip only. A detached canvas and VP8 recorder encode the actual native captures. The result includes sample times and horizontal animation positions. The recorder runs outside the performance measurements.

## Reading measurements

With `--perf` the 100% run collects six one-second samples after warming up. The idle sample has five waiting sessions and no injected events. A 50 ms timer requests alternate 53 and 54 session snapshots plus alternating queued and observed events. Compare the actual number of timer events with the coalesced session reads. Scheduling varies by host load.

CPU is the sum of Electron's per-process CPU percentages, averaged over the samples. Private memory and working sets are sums of Electron process metrics converted to MiB. Working sets may count shared pages more than once. All of these include the blank Workbench and synthetic transport. The separate GPU metric is the busiest Windows GPU engine counter among those processes per sample, up to four samples. Where these counters are unavailable the result records that limitation. The GPU process's CPU utilization is a separate measurement. The PowerShell helper processes are excluded.

These are short synthetic comparisons with the same foreground content and process family. A physical mouse, physical display hotplug, exclusive fullscreen games, native global shortcut registration, real engine recovery and long-running power consumption remain outside this experiment.
