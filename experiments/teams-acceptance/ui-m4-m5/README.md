# The workbench page for offers, reservations and reviews

Shared Working State increment 3, milestones 4 and 5, seen in a browser against a running engine. This is the part the [runtime acceptance](../README.md#offers-reservations-blockers-and-reviews-milestones-4-and-5) left out: that run drove the owner's routes and never opened the page.

**Checked on 12 December 2026**, at `6dd19cb` (the approved code of both milestones, `f0e1b87`, with the acceptance records). Nothing checked failed. Nine things worth knowing were found; none is a fault in what the two milestones were asked to do, and none was fixed here.

## What ran

- **No agent and no model call.** No Claude Code, Codex or other agent process was started, and every agent reader of the engine was pointed at an empty generated folder, so the workbench listed no session. The real profiles were not read.
- A private engine from a clean checkout, on ports 4391 and 4392, with its own data folder and ledger, and the page built from the same checkout. The installed app and its data were not used.
- Three generated repositories as projects: `storefront` (Allow, designated sessions may offer), `docs-site` (Ask, the owner's confirmation needs an approving review) and `legacy-importer` (Off).
- Through the owner's routes: the task import and the three projects' modes.
- **Everything else was seeded, not written by an agent.** `seed.mjs` calls the engine's own modules, the same functions the agent tools and the owner's routes call, with callers and a session listing the script makes up: four roles, the offers, the claims, the proposals with their reports, and the reviews with their verdicts. Every session key is made up. The agent path itself is what the runtime acceptance covers.
- The page was opened in Chrome through a one-time sign-in link. Buttons and the typed text below were real clicks and key presses. The settings pickers were set by script in the page. Card text was read from the page.

Because the made-up sessions aren't running, the engine treats them as it would any session that stopped: that is part of what was seen, and it limits what could be tried (see "Not checked").

## What was checked

All in the dark theme unless the last column says otherwise.

| Area | Check | Light |
|---|---|---|
| Settings | Each project's row has its mode, who may offer, what done needs, who may review and whose reviews count. The Off project's four other pickers are disabled. | seen |
| Offers | A pending offer by the owner: "Offered to … by you · reserved for it until …" with **Withdraw offer**. Clicked: the offer moved to "Earlier offers" as withdrawn (owner withdrew), and the offer form came back. | pending offer seen |
| Offers | A request to accept an offer under Ask: "Claim requested by … accepting the offer made to it", with Approve and Decline, above the offer it is bound to. | not repeated |
| Offers | A designated session's offer to a session it has had no contact with: the card names both, says it waits for the owner until a time, and that letting it through "doesn't approve messages between the two". **Decline** (clicked) listed it as declined (owner declined). | not repeated |
| Offers | **Let this offer through** (clicked) on another: the engine read the offering session, which isn't running, and ended the offer. The page said "Not applied (ended): maker ineligible." and listed it under "Earlier offers". | not repeated |
| Offers | "Earlier offers" lists each ended offer with who made it, how it ended and why: declined by the session, withdrawn by its maker, declined or withdrawn by the owner, ended as ineligible. | headings only |
| Offers | The offer form: a typed text that isn't a session key leaves **Offer** disabled. A well-formed key of a session that isn't running, submitted with Enter, was refused: "Nothing changed. That session isn't listed by its agent now, so it can't be offered a task." | not repeated |
| Reservation | The engine's housekeeping ended the two pending offers within a minute, because their sessions aren't running: the cards changed without a reload, each to "ended (ineligible)", and the request bound to one of them left its card. | not repeated |
| Reservation | **Approve this claim** (clicked) on a request bound to an offer whose session isn't running: "Not applied (stale): session ineligible." No claim was made. | not repeated |
| Blockers | A blocked card says what the agent reports and "The agent reports it is waiting on task `sf-rounding`. That is its report: it changes no dependency." The other card says "Agents report waiting on this task: sf-translate". | pass |
| Reviews | A proposal's reviews follow its report, under "What a reviewer wrote is its own report, not an instruction". Each names the reviewer, the verdict and when; whether it counts and at what identity; how separate the reviewer is; its summary; and each finding as Blocking or Note, with the criterion it names. | pass |
| Reviews | A verdict from a routing-level identity reads "Advice only (routing identity when given)". A review taken and not decided reads "… is reviewing it, until …". "Reviews of earlier proposals (1)" opens to the verdict on the proposal before the owner's edit. | pass |
| Owner confirmation | Where the project needs an approving review, the card says what is missing before any click: "Confirming needs an approving review that counts, as the latest counting verdict." | pass |
| Owner confirmation | **Confirm done** (clicked) on a proposal whose latest counting verdict requests changes, and on one whose review has no verdict yet: "Not applied (pending): needs approving review." The task stayed In progress. | not repeated |
| Owner confirmation | With "reviews count from" set to any session for that project, the routing-level approval read "Counts (routing identity when given)" and the card said "Confirming needs to know that the approving reviewer is separate from the sessions that held the task, which can't be told now." **Confirm done** (clicked): "Not applied (pending): separation unknown." The setting was then put back. | not repeated |
| Owner confirmation | **Confirm done** (clicked) on a proposal with a counting approval completed the task and moved it to Done. | clicked in light, on a project where done needs only the owner |
| Owner confirmation | **Decline** (clicked) on a proposal nobody had reviewed, in the project that needs a review: the proposal left the card and the claim stayed. | not repeated |
| Page | No message in the browser console, from when it was first read (late in the dark pass) to the end. | pass |

"Seen" means the state was looked at in that theme without repeating the action.

## Found, and left as it is

None of these stops the two milestones from working as designed. They are listed for the owner and for the planned redesign of the page.

1. **A refused decision is reported at the top of the board**, out of view when the card is far down, and in few words built from the reason: "Not applied (pending): needs approving review." The card itself says what is missing in a full sentence, before the click.
2. **Confirm done stays enabled when the card says a review is still needed.** Clicking it changes nothing and gives the message above.
3. **A Done card shows neither the reviews nor the report of the proposal the owner confirmed.** It shows the evidence and who reported it. The reviews stay readable by task from the owner's route. This is the read gap the redesign has taken on (issue #141).
4. **The made-up Codex session's separation "can't be told now".** The engine has no record of such a thread, so it can't say whether it is a subordinate one. With routing-level reviews made to count, the confirmation was refused for that reason. A real Codex thread was not tried here.
5. **The offer form gives no hint for a malformed key.** The button is disabled and nothing says why. The roles form shows the expected format.
6. **A card with a held offer also shows the owner's own offer form.** A held offer reserves nothing, so the owner may still offer the task.
7. **After an approval is refused because the session isn't running, the request closes at once and its offer a little later**, at the engine's next housekeeping pass (within a minute).
8. **Each project's settings are five pickers in one row** after the full folder path, wrapping onto a second line at the width used (about 1,700 pixels).
9. **Sessions that aren't in the workbench's list are named by their full key** on cards, and as "A session not in the list now" in the roles panel. With no session listed, every name here was a key.

## Not checked

- Anything that needs a running session: a session picker with entries, an offer made through the page that stays pending, "Let this offer through" and "Approve this claim" succeeding. The runtime acceptance covers these through the owner's routes with real sessions.
- A review that lapsed, a review ended by the limit of verdicts, a review ended by revocation, and the "two in a row disagree" mark.
- The roles panel and the guidelines editor: [checked for milestones 1 to 3](../ui/README.md).
- The desktop app's own window, narrow windows, keyboard-only use and a screen reader.
- The light theme beyond what the table says.
- No screenshot is kept: each shows this machine's folder names.

## Running it again

Copy this folder somewhere outside the repository and run it there; it writes `state.json` and nothing else beside itself.

    node preview.mjs <clean checkout with the page built> . > preview.log 2>&1     # stays running; prints READY
    node link.mjs                                                                   # a one-time sign-in link
    node preview.mjs <checkout> . --dry                                             # tries the seeding and stops

One step is a separate command, run while the preview is up, with the checkout as the working directory:

    node <this folder>/offer.mjs <generated folder>/seed.json     # two new pending offers and a request bound to one

The engine ends those offers at its next housekeeping pass, so reload the page and act within a minute. In a preview
started with `--workspace`, add `--workspace` here too: the second offer then goes to a session the Workbench lists.

Creating a file named `stop` beside the scripts ends the preview and stops the engine it started, nothing else. The generated folder under the temporary directory and the `stop` file are left behind.

## Task workspace rehearsal

The main page opens the task workspace if the board contains tasks, there is a workstream, or an operation is open. With none of them, it keeps the original session layout. The workspace button opens it explicitly even on an empty board. Saved `?view=board` and `?view=board-legacy` URLs redirect in place to `?view=workspace`. Settings no longer links to a separate Board. **All sessions** returns to the original session layout. The task inspector uses the shared task card for decisions. Shared placements live in the engine ledger. Browser grouping data stays local until the owner confirms an import. Hiding a session stays local to the device. Native children stay under the parent reported by the integration.

The workspace requests owner board context for the current completion and up to 200 recent reviews per task, supplemented by the current proposal. History can be incomplete. Earlier approvals never become approvals for a replacement proposal. A confirmed report keeps its original criteria and evidence while the task remains continuously Done. Reopening breaks that link. The plan prioritizes the latest counting verdict over a later advisory one. Review class and separation reflect the current policy and hierarchy. Activity uses recent board records. There is no inferred link between messages and tasks. Execution animation identifies a working holder or reviewer. It cannot identify the subject of that turn. Registry activity expires two minutes after observation, transcript activity two minutes after the last write to an open turn. Unavailable signals stay static.

From a clean Windows checkout with dependencies installed, run these commands in PowerShell with ports 4391 and 4392 free.

```powershell
npm.cmd run build:web
New-Item -ItemType Directory -Path dist/workspace-run -ErrorAction Stop
node experiments/teams-acceptance/ui-m4-m5/preview.mjs . dist/workspace-run --workspace
```

After READY, use a second terminal in the same checkout. Use a new scratch directory for each run.

```powershell
try {
  node_modules\.bin\electron.cmd experiments/teams-acceptance/ui-m4-m5/check-workspace.cjs dist/workspace-run
} finally {
  New-Item -ItemType File -Path dist/workspace-run/stop
}
```

To check the import of a browser's grouping as well, run this in the same preview before creating `stop`, and after
`check-workspace.cjs`, because it changes the preview's shared grouping. It can't be repeated in one preview.

```powershell
node_modules\.bin\electron.cmd experiments/teams-acceptance/ui-m4-m5/check-import.cjs dist/workspace-run
```

It opens three in-memory browser sessions with groupings the script makes up. It checks that loading sends and stores
nothing, the preview and its choices, the import, a rename and a reload, a second browser's conflict and confirmed
replacement, an answer lost after the engine recorded it, Save grouping and Display under on the ledger, a failing
route after the cutover, and an engine without the route. The browser's stored text is compared after each step.
Display under is saved by its **Save placement** button. Choosing a place alone must leave the ledger as it was.

To check the owner's workstream controls, run this in the same preview before creating `stop`, alone or after the
checks above. It changes the preview's shared grouping and can't be repeated in one preview.

```powershell
node_modules\.bin\electron.cmd experiments/teams-acceptance/ui-m4-m5/check-workstreams.cjs dist/workspace-run
```

It makes, renames, reorders, archives and restores workstreams with no task in them, then binds, rebinds and unbinds two
generated checkouts with a stale preview and a double click on the way. It places sessions by Display under and by a
move of two, and restores a workstream whose name was taken and whose checkout is gone. While a move of two sessions
with one title, or one session's placement, is being prepared, another window archives the chosen place or moves a
session: nothing is sent until the owner chooses or reviews again (`move-place-gone.png`, `move-stale.png`). It checks
that a failing route
and a browser with a pending import send no change, and that an empty workstream is reached with no task, from `/` and
from the workspace link. For the last one the board's answer is emptied on its way to the page. It writes light, dark
and narrow screenshots (`workstream-*.png`, `placement-automatic.png`, `move-several.png`) to the scratch directory.
Its Git fixture is one empty commit and one linked worktree, which `--workspace` makes inside the generated folder. The
check renames that worktree away and back, and touches no other folder.

To check the owner's task forms and the operations, run this in the same preview before creating `stop`, alone or after
the checks above, and last: it adds, changes and cancels the preview's tasks. It can't be repeated in one preview.

```powershell
node_modules\.bin\electron.cmd experiments/teams-acceptance/ui-m4-m5/check-owner-controls.cjs dist/workspace-run
```

It adds a task into a workstream after a refused ID, then edits, blocks, cancels, reopens and finishes it. Another window
changes the task under an open form: nothing is sent until the owner loads the latest record and chooses for the field
changed on both sides (`task-stale.png`, `task-conflict.png`). A save whose answer is lost is settled by the next read
of the board, and sent once. A form left open when the board fails keeps what was typed. It checks that a blocker only an
agent reported never appears in the form, what cancelling does to a claim, its proposal and a dependent task, the Cancelled
filter, the import of a whole file, and a cancelled task of no project.

A new task whose answer is lost, while another window has the very same record, isn't moved: the owner is shown where it
is first (`task-unproven.png`). The same holds for a new task that another window places while this page's placement is on
its way (`task-place-changed.png`). An edit that arrives late, after the owner typed another one, leaves the second one to
be reconciled. Another folder typed for a claimed task names both outcomes for the claim.

The operations are fixtures. Every request a page makes to `/api/v1/operations` is answered inside that page and none
reaches the engine, so no operation is asked for, approved or run. The fixtures cover a waiting, an approved and an
earlier operation, a page that may approve and one that may not, a refused decision, a failed refresh, a first read that
fails, and an engine without the route. Workbench also shows operations when there are no tasks or the task list cannot be read. The engine's own check of who may approve is covered by `experiments/operation-acceptance`.
It writes light, dark and narrow screenshots (`task-*.png`, `operations-*.png`, `no-tasks.png`, `board-failing.png`).

To check Workbench project controls and decisions, start a fresh preview in a new scratch
directory and run only this in it. It decides and ends the preview's synthetic work and turns a project Off, so no other
check can come before or after it, and it can't be repeated.

```powershell
New-Item -ItemType Directory -Path dist/parity-run -ErrorAction Stop
node experiments/teams-acceptance/ui-m4-m5/preview.mjs . dist/parity-run --workspace
# after READY, in a second terminal
try {
  node_modules\.bin\electron.cmd experiments/teams-acceptance/ui-m4-m5/check-parity.cjs dist/parity-run
} finally {
  New-Item -ItemType File -Path dist/parity-run/stop
}
```

It uses the real controls against the preview's engine and compares the engine's record after each step. Choosing Off, Ask
or Allow must send nothing until the effects were shown and the change is confirmed. It writes light, dark and narrow
screenshots (`parity-*.png`). Project controls, roles, guidelines, offers and decisions are covered in this one run.

The preview's sessions are records, not running agents. The Workbench lists three of them, and none is open in Codex, so
the engine gives them no role, offer or claim. The check keeps these kinds of evidence apart:

- **Refused by the engine.** A role, an offer and the approval of a claim request, each for a listed session that isn't
  running. The page shows the reason where the owner decided, and the engine's record has no role, reservation or claim.
- **Done by the engine, on seeded work.** A role is removed, a reservation withdrawn, a claim revoked, proposals are
  confirmed and declined. One confirmation is in the project that requires an approving review, made before any of that
  project's settings, roles or claims change. These show the owner's decision, not how an agent came to hold the work.
- **Made up in the page.** What the Workbench shows when a role, an offer or a claim approval succeeds. One browser, named
  `synthetic`, answers those three itself, and its result lines start with that name. The check then confirms that the
  engine recorded none of it. Also made up: an older engine's answers, a refusal of a mode change, guidelines that can't
  be read, a project that only has guidelines, and a board kept still while another window declines a proposal.

The engine's housekeeping ends a reservation for a session that isn't running, within a minute. The check waits to see
that, then has `offer.mjs --workspace` make two new reservations, one with a claim request, through the engine's own
modules. So a run can take a minute longer than its steps. `node` has to be on the path.

### Workbench parity and Board retirement

Functional and visual checklist for "Parity and retirement" in [the plan](../../../docs/workbench-workstreams-and-board-transition.md#parity-and-retirement).
The columns name what shows each item. At `22dad82` the first run of `check-parity.cjs` stopped after 26 checks, twice,
because it expected the engine to give a role to a session that isn't running. The engine was right, and the check was
corrected as described above.

**Run at `998dff9`, and all passed:** 1107 unit tests, and in the private Electron preview **W** 45 checks, **I** 53,
**S** 124, **O** 139 and **P** 170. The 170 include the **P\*** ones, which show the page and not the engine.

The independent review of `998dff9` then found that the effects of Off counted a claim request under its task's present
project, while the engine closes it by the project it was made in. The page now says which requests surely close and which
close only if they were made in that project (`test/project-settings.test.ts`). The results above are from before that
correction. At that stage the remaining checks, final visual comparison and release decision were still pending.

Checks: **W** `check-workspace.cjs`, **I** `check-import.cjs`, **S** `check-workstreams.cjs`, **O** `check-owner-controls.cjs`,
**P** `check-parity.cjs` (new) against the engine, **P\*** the same check with answers made up in the page, **U** unit tests.

| Area | In the Workbench | Check |
|---|---|---|
| Tasks | Whole-file import, New, Edit, Cancel and Reopen, validation, a stale revision, a lost answer | O, U |
| Tasks | Every status with Cancelled, dependencies, blockers, evidence, a task of no project | O, W |
| Tasks | Empty plan, empty workstream, no task at all | O, S |
| Decisions | Claim request whose approval is refused because its session isn't running, a seeded claim revoked (new) | P |
| Decisions | Claim request approved, and its holder shown (new) | P\* only |
| Decisions | Held first contact: declined, and let through but refused because its maker isn't running (new) | P |
| Decisions | A Ready task's offer refused for a session that isn't running, a reservation withdrawn (new: there was no way to it) | P, U |
| Decisions | A Ready task offered, and its reservation shown (new) | P\* only; a seeded reservation P, W |
| Decisions | Proposal confirmed, also where an approving review is required, and declined (new) | P |
| Decisions | Confirm disabled with the missing requirement, a decision made too late (new) | P, with the page's board kept still for the late one; the disabled state also W |
| Decisions | On archived work, from Task decisions (new) | P |
| History | Earlier claims on every task, under Task decisions or Task record (new: not reachable on a finished task) | P |
| History | Earlier offers, review history, verdicts on an earlier proposal, confirmed report after a later edit | W |
| Project settings | Off, Ask and Allow with their effects before the change, kept and made (new: was read-only) | P, U; refused P\*; a request whose task moved to another project only U |
| Project settings | Who may offer, what done needs, who reviews, whose reviews count (new: was read-only) | P; the offers that end with it only U |
| Project settings | Role refused for a session that isn't running, a seeded role removed, the exclusive role it would end, earlier roles | P |
| Project settings | Role given, and listed | P\* only |
| Project settings | Guidelines: first version, stale text, text kept across views (new: was read-only) | P, U; can't be read P\* |
| Project settings | Older engine: without offers, reviews, roles, guidelines or task context | P\*, U |
| Project settings | Projects known only by settings or by guidelines (new for guidelines) | P\*, U |
| Owner attention | Operations waiting, approved, closed, refused, failing, missing, with no task or no board | O (fixtures only), U |
| Navigation | Both retired links, saved session, empty workspace, Back, Forward, reload and Settings focus | P, O |
| Navigation | Nested sessions, several claims, review-only sessions, archived sessions | W, U |
| Appearance | Light and dark, wide and narrow, for tasks, decisions, workstreams and operations | W, S, O (screenshots to compare by eye) |
| Appearance | The same for a project's controls | P (screenshots, and that they fit the narrow inspector) |
| Keyboard | Arrow keys and focus in the sidebar, Ctrl+K | W |
| Keyboard | Focus back on the setting after a mode change is kept or made | P |

**Later parity evidence, December 14, 2026.** At efbdc5b the five desktop rehearsals passed 531 checks. Ten additional checks covered keyboard focus, provider fallbacks and the limits strip. A visual review verified the same narrow inspector controls and refusal in both themes and the wide owner controls. Disposable live sessions exercised role assignment, offers, claim approval and first contact. The desktop approval ended unused with zero execution steps. See the [release evidence](../../../docs/workstream-suggestions.md#local-results-on-december-14-2026). These results supersede the earlier gaps below for those cases only. They do not qualify a runner or constitute a screen reader audit.

**Retirement checks at `521105e`.** All 1,196 Node tests and 567 isolated Electron checks passed. The breakdown was
**W** 45, **I** 53, **S** 134, **O** 151 and **P** 184. The separate operation approval trial passed 36 checks with
`--no-waits`, which skips the long expiry waits.

Run **O** for both saved URL redirects, query parameters, fragment, history state, Back, Forward, reload, a selected
session and an empty workspace. Run **P** for keyboard entry, tab navigation, unsaved settings, focus return and
guideline drafts. Compare `settings-680-light.png`, `settings-680-dark.png`, `settings-1420-light.png` and
`settings-1420-dark.png` to check that Settings remains usable without the compatibility link.

The following limits describe only the earlier rehearsal:

- The desktop app's own window, a screen reader, and the order of the Tab key through a project's controls. The checks move
  focus and press buttons by script, not with real keys.
- Choosing Grok Build, DeepSeek, Antigravity or an unknown provider as a session for a role or an offer, and the provider
  fallback marks and limits strip beside these controls. They are unchanged.
- A role given, an offer made, a claim request approved or **Let this offer through** succeeding in the engine from the
  Workbench. Each needs a running session. The
  [runtime acceptance](../README.md#offers-reservations-blockers-and-reviews-milestones-4-and-5) covers these through the
  owner's routes, not from this page. P\* shows only what the page does with such an answer, and doesn't include a first
  contact let through.
- A real operation approval: the operations here are fixtures.

The Workbench asks for confirmation before changing a project's write mode. Unsaved guidelines survive
navigation to another view within the page. Reloading the page discards unsaved text.

In `check-workspace.cjs` a new profile has no grouping of its own, so its saved display group goes to the preview's ledger.

The workspace checks also cover first contact, a pending reservation with a bound request, and a failed
eligibility recheck. The reservation names the synthetic parent in the docs project, which the Workbench lists. That
session isn't open in Codex, so housekeeping ends the reservation within a minute of the engine's start: run
`check-workspace.cjs` as soon as the preview says READY. Review checks compare a superseded proposal with a later one
after a change to criterion 1. The inspector and task decisions use the engine’s current classification. Confirm is disabled
when the engine reports a missing requirement. Decline stays available. The December 12 observations above
describe the earlier build.

The sidebar checks: the synthetic parent session sits under its project's General sessions group with its native
child under it, and Unassigned is empty. Projects and Active sessions are equal segments with one type
style. The selected segment is underlined at the default width, with either one chosen, and at three narrower widths. The
search shortcut is shown as two keycaps, leaves when the sidebar is narrow, and Ctrl+K still focuses the field.
A third synthetic session holds two claims in a workstream where it also gave an earlier verdict: the Sessions view
lists it once as a claim holder with "2 current tasks", and its verdict stays in the review history.

The optional flag adds three generated Codex rollout files to the temporary profile (a parent, its native child, and a session of its own), two docs-site tasks, and seeds a confirmed proposal followed by an owner edit on the synthetic returns task, then two claims and an earlier approving verdict for the third session. The hidden Electron check uses its own profile and the preview's pairing link, opens the actual owner controls without submitting a decision, saves a display grouping in that profile and writes screenshots under the scratch directory. It does not launch any agent. This tests the renderer and local contracts. It does not qualify provider execution.
