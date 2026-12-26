# Workbench workstreams and the Planning Board transition

13 December 2026 · Owner-approved direction · Built and merged on 14 December 2026 (PR #154 to #160). The Planning Board
retired on 15 December (PR #176). The text below is the plan as written before implementation.

Claude Code owns implementation. An independent Codex session reviews this plan and each integrated implementation
revision. This change records the design only. It authorizes no implementation start, production change, ledger
upgrade, restart, merge or deployment. The baseline is main at `034e54d`.

The owner can create a workstream before there is a task, group several Git worktrees under it and still find
the work after removing those worktrees. The desktop and paired browsers see the same organization. The Workbench
becomes the place to manage existing tasks and owner decisions. The Planning Board remains available during a
one-release transition after verified parity.

## Ownership of data

The engine ledger is authoritative for organization. The Workbench reads the following records through a
versioned owner-only interface. All references to workstreams use immutable, engine-generated UUIDs. A rename,
reorder, archive or restore keeps the ID.

| Record | Identity and invariants |
|---|---|
| Workstream | UUID, engine project ID, display name, position, active or archived state, revision and timestamps. Allow empty streams. Require a unique active name in each project. Resolve a name collision explicitly before restoring. |
| Task placement | Exact [placement key](../web/src/workspace.ts) of project, task ID and creation time, plus workstream ID and milestone. A task may only be placed within its project. Retain the original key for history if an owner edit moves the task to another project. Show the current task in its new project's default plan until placed there. |
| Session choice | Top-level session key and an explicit target of workstream ID, project General or Unassigned. Absence of a choice means Automatic. Keep the owner's choice separate from observations. |
| Worktree binding | Binding ID, workstream ID, verified repository and checkout identity, canonical root, verification time and active or retired state. Many bindings can point to one stream. Each checkout has at most one active binding. |
| Verified placement | Top-level session key, binding ID and generation, workstream ID, verified project and time. Retain these facts independently of the current filesystem and subsequent changes to the binding. |
| Import receipt | Source format, canonical snapshot fingerprint, accepted mappings to stable IDs and per-entry outcomes. Store receipts in the same ledger transaction as the accepted changes. |

Keep the existing **Task plan** fallback for tasks without placement, including the **No project** group for
projectless tasks. Use a distinct default identity per project, independent of the visible label. Materialize a
stable ID when the owner first needs a persistent target. Renaming a stream or reusing its old name cannot
retarget any reference. Include projects known only through workstreams or their history in the owner view.

[Shared Working State](working-state.md) remains the single authority for tasks and revisions. Claims, offers,
reports, reviews, roles and guidelines stay with their existing services. A read-only projection can combine
these records for display. No authorization, billing, messaging, role or claim decision reads a workstream,
binding, suggestion, placement or import receipt. Moving work never edits the task's project, grants access,
starts an operation or changes another session's privileges. Keep agent APIs and tool output unchanged for W1–W6. The owner-approved [A1–A5 amendment](ongoing-initiative-organization.md) permits only separate, default-off, capability-gated tools for the caller's current initiative. Its design requires independent review before implementation.

### Owner interface and concurrency

Propose `GET /api/v1/workbench/workstreams` for a versioned snapshot with placements, sources, archived records
and suggestions, and `POST` on the same path for owner actions. Use the existing owner route protections.
Support create, rename, reorder, archive, restore, bind, unbind, rebind, move tasks or top sessions, clear a
choice, preview import and apply import. Allow selection of several General sessions in one move.

Use a ledger revision for the organization snapshot. Validate the expected revision, target IDs, current subject
identity and all affected records inside one write transaction. Reject stale or partial batches with a conflict
and a fresh preview. Publish a change notification after commit so other windows refresh. Record verification
through engine observation, independently of page reads. Recheck binding generation and owner choices before
saving. An identical observation causes no write or notification.

## How placement works

Keep the [native session hierarchy](../web/src/sessionTree.ts). Only a top session can move. Descendants follow
it. Preserve review attribution by task, proposal, revision and reviewer key even when the reviewer moves.
A reviewer who also holds claims or has children remains visible with their sessions.

Apply these rules in order and show the winning reason in the inspector.

1. Honor the owner's **Display under** choice, including explicit Unassigned and project General. Moving a
   session away from automatic placement creates an override. Choosing **Automatic** clears that override and
   previews the resulting placement before applying it.
2. Use the session's retained verified association. For a previously unplaced session, record a match only
   when the engine verifies the checkout and its live binding. An owner can detach the session to General or
   Unassigned, move it elsewhere, or explicitly replace a retained association after seeing the affected sessions.
3. Otherwise use the unique stream of current claims and current reviews, as in
   [workspace.ts](../web/src/workspace.ts). Ended work and several distinct streams yield no match. This is a
   transient display rule. Choosing to keep the result makes it explicit.
4. Fall back to General for the engine's display project, then the existing unambiguous project from board
   records and live designations when applicable. Otherwise use Unassigned. Preserve the existing rules for
   review-only sessions. Never infer membership from titles, provider, branch, folder name or remote.

### Verify a checkout once for each newly matched session

Use the engine's canonical project resolution and [Git boundary logic](../src/messaging/projects.ts). Verify the
actual recorded directory, linked checkout root, Git administrative directory and common repository against the
binding. Check the linked worktree's backlink and project agreement. The nearest surviving ancestor used by
[session project display](../src/session-projects.ts) is insufficient evidence. If evidence is missing,
ambiguous or inconsistent, make no new match. Offer an unbound verified checkout as a suggestion. Only the
owner can create or accept a binding.

Track checkout identity and binding generation beyond path strings. On disappearance or replacement, suspend
new matches until reverified. A recreated checkout at the same path requires a fresh binding when continuity
cannot be established. Never attach an old, formerly unverified session to a replacement solely because its
recorded path now exists. A verified session keeps its original placement after removal, pruning or restart.

Unbinding stops new matches. Rebinding retires the previous generation and changes future matches. Show the
owner which existing sessions would be affected and offer a separate, explicit move. Retain earlier evidence
and skip owner overrides. Undo a move by selecting the previous target or Automatic. Undo a binding by
unbinding and offering to detach its automatic matches. Explain the resulting placement before confirmation.

### Archive and restore

Archive removes a stream from active navigation, new placement targets and automatic matching. Keep its
position, bindings, task and session associations, and review links readable under **Archived**. Keep outstanding
decisions accessible in owner attention, even for archived work. Archiving never cancels a task, ends a claim,
hides a pending decision or archives a native session. An owner can move an item out explicitly.

Restore the same ID and remaining associations at the saved position, or the nearest free position. If the name
is taken, ask for a new name. Reverify bindings before reactivation. Leave missing or reassigned checkouts
inactive and show the conflict. Never reclaim a checkout or item moved elsewhere while archived.

## Bring over a browser's placements

Today [Workbench.tsx](../web/src/Workbench.tsx) reads `agent-connector.workspace.v1` from local storage. Each
browser may hold different choices. Offer **Import this browser's grouping** with a preview. Never upload on
page load, clear the source automatically or dual-write after cutover.

1. **Read and validate.** Read the original value without converting a parse failure to an empty layout. Check
   schema, size, keys and bounded labels on both sides. Match task keys as the exact JSON tuple
   `[project, id, createdAt]` and preserve milestones. Resolve legacy session targets as the JSON tuple
   `[project, name]`. An empty string means explicit **Unassigned**. An absent key means no instruction and
   cannot clear an engine choice. Preserve valid session-only groups. Flag unknown tasks, changed project or
   creation time, missing sessions, child keys, malformed values and ambiguous targets for resolution.
2. **Preview.** Group by project and legacy stream label only for this conversion. Show proposed creations,
   exact matches, conflicts and skipped entries. Map to existing IDs through a recorded mapping or owner
   confirmation. Never silently merge by name, revive an archive or replace an engine choice. For each conflict
   offer keep engine (default), choose a target or create with a distinct name. Require explicit confirmation
   to replace a placement. Leave invalid entries intact locally for correction.
3. **Apply once.** Bind the preview to the source fingerprint, decisions and ledger revision. Revalidate the
   subjects and choices on apply. Atomically commit the accepted set and receipts, or roll back all of it.
   Look up a completed request before rejecting a retry as stale. A lost response or repeat from a second
   browser returns the recorded result without recreating a stream or replaying an old placement over a newer
   one. Reuse accepted mappings after rename. Repreview changed, unresolved or conflicting entries against
   current IDs. Serialize competing imports so a stale preview cannot win.
4. **Verify.** Show the outcome and reload from the ledger. Keep the source as a recovery copy. An older engine
   with a confirmed missing route can retain the original local behavior with a notice. A timeout, incompatible
   response or denied request must never silently switch a ledger-backed client to writable local state.

## Task forms and owner attention

Use [the existing owner route](../src/server.ts) `POST /api/v1/working-state/tasks` and
[WorkingState](../src/working-state.ts). Add only the missing client binding for update. Preserve validation,
dependency checks, project canonicalization and [owner edit effects](../src/working-claims.ts). Show actions only
when supported by the connected engine and the current lifecycle. Any new transition requires separate approval.

| Form | Existing operation | What to verify |
|---|---|---|
| New | `api.importTasks` with a one-item `tasks/1` file | Use the existing atomic import, show duplicate ID or dependency errors, and retain full file import. |
| Edit | `action: "update"` with a complete `TaskInput` and `expectedRevision` | Keep the ID fixed. Start from the original owner record, including evidence and unchanged fields. Exclude projection fields such as a claim's reported blocker. |
| Cancel | Same update with status `cancelled` on eligible unfinished tasks | Confirm consequences and clear the status-specific blocker. Let the engine end affected work. |
| Reopen | Same update to `open` for eligible cancelled or done records | Keep history and evidence. Recompute readiness from dependencies. Never resurrect a claim, offer or approval. |

Ready and Waiting are derived columns. A blocked task needs a blocker, other statuses disallow it, and Done
requires evidence. Explain revision effects on outstanding offers, claims and proposals before saving. On a
conflict, retain the draft, show the engine response and require reload and reconciliation before retrying.
A display move uses only the organization route. If placing a newly created task fails, retry just the placement.

Move [OperationApprovals](../web/src/OperationApprovals.tsx) into the Workbench's all-project owner-attention
area alongside task decisions. Count pending operations separately from tasks and waiting sessions. Keep active
approvals available for revocation and earlier decisions available for inspection, even with zero tasks or
a failed task query. Preserve exact scope, request ID, digest, billing disclosure, expiry, refresh notices,
confirmation and the existing `canApprove` gate. Continue to use the operation API for approve, decline and
revoke. Update desktop-only guidance to point to the Workbench. Do not expand browser permissions.

## Parity and retirement

Use the [compatibility release Board](https://github.com/nightwindtilldawn/agent-connector/blob/cb5166bfb02d97c096c135a21df97e3c0baee52b/web/src/Board.tsx) as the functional checklist. Share components between both views
during the transition. Preserve the approved Workbench sidebar, Plan, Activity and Sessions views, inspector,
typography, spacing, themes, provider marks and usage indicators. Reuse `AGENTS` in [api.ts](../web/src/api.ts),
[AgentLogo](../web/src/AgentLogo.tsx), the neutral fallback and [theme rules](ui-color-theme-spec.md).

| Area | Evidence required in the Workbench before retiring navigation |
|---|---|
| Tasks | File import and all four forms, validation and stale revisions, every status including Cancelled, dependencies, blockers, evidence, projectless tasks, empty plans and empty streams. |
| Decisions and history | Exercise shared `TaskCard`, `TaskOffers`, `ProposalReviews` and report components for requests, revocation, offers, proposals, review requirements, confirmation, refusal, earlier claims, notes and reviews. |
| Project settings | Exercise the existing write-mode picker, `OffersSetting`, `ReviewSettings`, `BoardRoles`, designations and versioned guidelines editor. Keep capability checks and older-engine notices. |
| Owner attention | Pending, approved, expired and closed operations, refusal and stale results, desktop and paired browser, no tasks, archived work and unavailable task data. |
| Navigation and appearance | Compare light and dark, wide and narrow layouts, keyboard navigation, provider fallbacks, limits strip, nested sessions, multiple claims, review-only sessions, saved links, reload and Back. |

Record results using synthetic data in the [isolated UI rehearsal](../experiments/teams-acceptance/ui-m4-m5/README.md).
Existing component reuse alone does not establish parity. Correct any missing behavior and rerun the affected
checks before switching navigation.

- **Before parity**, keep the existing board reachable. Verify the Workbench is reachable without tasks, including
  when an empty workstream or pending operation is the only work. Keep an explicit workspace URL stable.
- **First release after verified parity**, remove the top-level Planning Board button and routine board shortcuts.
  Route old `?view=board` links to the Workbench via [viewAt](../web/src/workspace.ts). Offer one clearly labeled
  **Legacy Planning Board** compatibility link to `?view=board-legacy` in secondary navigation, reachable even
  when workspace loading fails. Keep the shared components and one underlying task system.
- **Following release**, remove the compatibility link, legacy page and page-only code. Redirect both old URLs
  to the Workbench. Recheck history navigation and every shared control. Release approval remains separate.

## Delivery gates

1. Commit this plan and open a documentation PR. Obtain independent Codex review of the integrated revision and
   resolve material findings before Claude begins implementation. This PR contains no runtime or schema changes.
2. **Before allocating a migration**, fetch current main, reconcile [the migration list](../src/migrations.ts)
   with the question-delivery workstream and agree landing order with its owner. Record that agreement in the
   implementation PR. Only then allocate the next free migration. Recheck after integration, resolve collisions
   and repeat fresh-ledger and upgrade tests, including the agreed question-delivery ordering. No slot is reserved.
3. **Ledger and owner interface.** Test fresh and upgraded synthetic ledgers, stale writes, concurrent windows,
   empty streams, archive and restore conflicts, and unchanged authorization, claims, roles and billing decisions.
4. **Placement and migration.** Exercise multiple checkouts, removal, restart, reuse, unbind, explicit override
   and undo. Test two disagreeing browsers, malformed input, interrupted apply, replay after rename and rollback.
5. **Workbench and board transition.** Record functional and visual parity, then apply the release sequence above.
   Require independent Codex review of each integrated revision and green CI. Keep production data, deployment
   and release actions outside this plan.
