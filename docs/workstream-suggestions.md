# Local Workstream suggestions

Select a project in the Workbench. Choose **Suggest grouping** to open a preview of local task history. Each run uses one project. Nothing is selected initially. The choices in the dialog stay local until you review and confirm them.

- Review proposed names and the task IDs supporting each name. Check the names you want to create. A new stream can start empty. Tasks stay where they are.
- Expand **Why this workstream?** or **Why no suggestion?**, then **Technical evidence** to inspect the historical claims, proposals, revisions, independent reviews and following native children. **Pin here** selects the proposed destination for review. Use **Placement** to redirect to an existing workstream or a selected new one. **Keep automatic** is the default. Choose its reviewed option to count an explicit decision. A pin overrides later automatic placement until you clear it. Review history stays with the task and proposal.
- Archived branches are excluded by default. Use **Preview settings and counts** to include them, then **Refresh**. Including them for review leaves device visibility unchanged. A placement is shared. If another tab changes archive settings, reload and review again.
- **Review changes** asks the engine for the exact effects. Only the final **Apply** button records them. Closing discards uncommitted choices. A stale preview cannot apply. After a lost response, an exact retry retrieves the recorded result if the write already landed.
- **Undo previous grouping** shows eligible changes from the last 20 original batches. Select changes and preview the inverse before confirming. Partial undo leaves the rest available. Undo restores Automatic for a pin and archives a newly created, untouched, empty workstream. Later edits, live work, conflicting child history, checkout conflicts or an association on the stream can prevent reversal. Deselect a conflict to proceed with the rest. Older placements can be edited through **Display under**.
- **Review binding** goes to the existing checkout preview with separate confirmation. A binding can affect future sessions. Unbinding keeps historical matches. Undoing a grouping has no effect on a separately confirmed binding.

## Conversational suggestions

In an ordinary reply an agent might say “I suggest grouping this session under Checkout reliability.”
Shared relay guidance for integrations offering `list_tasks` encourages at most one suggestion per
distinct ongoing initiative. Keep related tasks, fixes and reviews together. A new session is not a
new initiative. Agents rely on the context already available to them. This is advice, with no hidden
cross-session tracking or guarantee that isolated conversations know what another agent suggested.
The guidance is fixed, separate from owner-authored project guidelines and independent of initiative
tools or policies. The project selector uses the same owner display scope as manual placement, including No project. It never changes a session’s actual project access. No transcript is scanned and no reply triggers a write.

In the Workbench, open the top-level session’s **Details**. For an existing workstream use
**Display under**. For a new one choose **Create & Join Workstream**, review the session and project,
type a name and confirm. The shortcut requires shared grouping. It checks normalized names within the
project, including archived names and recorded aliases. Only the owner can replace a prior choice
and the dialog asks explicitly. Children continue to follow their parent. This display choice overrides
automatic placement until you change it or choose **Automatic**. It grants no permissions.

The owner request creates and places in a single transaction at the revision reviewed. If the session
or grouping changes, check its placement again. If the answer is lost, refresh before retrying.
A successful write leaves both changes in place. No second request is sent automatically.
The shortcut leaves the session open. It is independent of the historical preview below.

## Evidence and limits

The owner-only organization route reads existing task history and current project resolution. The first release uses local `direct/1`. A claim on a task placed in an active stream supports the same destination. A coherent component of two to eight unplaced dependent tasks sharing at least two title terms can support a new group. Independent reviews can block conflicting assignments. A review alone cannot establish a pin. Missing, ambiguous or unsupported evidence is a reason to abstain.

The source receives draft-local references, task terms and relationships. It has no imports, tools, provider connection, session titles, paths, transcript or write capability. A future semantic source would require separate approval and qualification. Owner confirmation and reversal use the organization service independently of scoring. Checkout advice uses verified W2 observations inside the engine. Organization affects display only. It never changes session identity, authorization, billing, messaging, execution, claims or project consent.

Only visible, verifiable top-level sessions are eligible. Existing pins, explicit owner placements, checkout matches, live claims or reviews, changes of project and incomplete branches are protected. Tasks beyond the history limits of three ended claims or 200 reviews are withheld. Preview covers at most 200 eligible sessions, 20 new groups and eight evidence rows per session. It reports overflow. A device inventory above 5,000 session keys exceeds the request limit. The same task title vocabulary can indicate unrelated work, so proposed groups always require judgment.

Migration 31 is provisional on base `efbdc5b`. It adds immutable batch receipts to the same ledger. The existing transaction writes ordinary Workstream records and the receipt together. Preview rolls back. A matching earlier engine requires a matching pre-upgrade backup. Restoring that backup alone would lose later changes.

## Synthetic evaluation

Run `node experiments/evaluate-grouping.mjs --development` for threshold comparisons and omit the flag for the frozen synthetic holdout. Groups are scored by exact task membership. Each proposed placement on an ambiguous label is an error. Placement accuracy uses proposed placements as its denominator. Coverage and ambiguity use all 874 generated subjects from 40 projects.

| Method | Proposed | Correct | Wrong | Ambiguous | Insufficient | Coverage |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Always abstain | 0 | 0 | 0 | 86 | 788 | 0% |
| Direct and new groups | 138 | 138 | 0 | 86 | 650 | 15.79% |
| Experimental ranking at 0.90 with 0.20 margin | 466 | 458 | 8 | 126 | 282 | 53.32% |

The selected method had 58 direct and 80 new-group placements. Its fixture accuracy was 100%, correct coverage 15.79% and ambiguity 9.84%. The experimental method had four errors among its highest-ranked 138 suggestions and remains disabled. Project resampling gave 95% ranges of 14.16–17.40% for coverage and 7.53–12.53% for ambiguity. All generated new groups follow one simple pattern. The zero observed errors and degenerate precision interval cannot estimate real-world reliability.

Real owner correction rates are unavailable. To measure without writing, open **Suggest grouping**, expand **Preview settings and counts**, leave archived sessions excluded, and review the counts before applying. Coverage uses only the displayed sample. Make explicit decisions in the dropdowns and close without applying. No choices are recorded. A manual choice on a row with no proposal is outside the correction denominator. Only explicit decisions on suggested destinations count as reviewed. The dialog counts redirections, keeping Automatic and unreviewed suggestions separately in memory. Redirections divided by reviewed recommendations are displayed for 30 or more reviews. Undo is a separate operation. No telemetry is sent.

## Rehearsal

Run `npm run check` and `npm run build:web`. Use the [private desktop fixture](../experiments/teams-acceptance/ui-m4-m5/README.md) from a clean checkout. In the preview command supply both `--workspace --suggestions`. In the Electron command run `check-parity.cjs` with the same scratch folder and `--suggestions`. This starts the generated author after checkout creation and before the synthetic claims. A second paired window provides an independent archive choice and holds an outstanding preview. Use a fresh disposable fixture for each run and stop it as described in the rehearsal instructions.

## Local results on December 14, 2026

At `3f08e8b` on `efbdc5b`, the complete local suite passed 1,122 tests, including migration rollback, newer ledger refusal, checkout replacement, partial undo, current project and child guards, invalid sources and a 217-eligible-session fixture. The page built successfully. The isolated two-window Electron run passed 32 checks with no renderer errors. The run included both themes, an archive changing after preview, withheld and explicitly included archived sessions, a stale second window, exact confirmation, atomic grouping, partial undo and a separately reviewed Git checkout. No real owner decisions or session transcripts contributed to evaluation.

The preceding Workbench parity gate at `efbdc5b` passed 531 desktop checks and 10 supplemental checks. Live disposable sessions exercised role assignment, offers, claim approval and first contact. The desktop receipt for `ead7ac64` recorded pending, approved and ended unused, with zero execution steps. It verifies desktop approval only. No runner was qualified. At that milestone, the legacy Planning Board remained available for the compatibility release.
