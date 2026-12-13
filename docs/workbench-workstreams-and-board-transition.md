# Workbench: independent workstreams and the end of the Planning Board page

13 December 2026 · Proposal for review · Nothing here is built · Audited at main `034e54d`

Two changes to the Workbench, in the order they should land:

1. **Workstreams become the owner's own records**, kept by the engine, that exist with or without tasks.
2. **The Planning Board page is folded into the Workbench** and its navigation retired once parity is checked.

Neither adds a task system. Tasks, claims, offers, reviews, roles and guidelines stay in Shared Working State
(`/api/v1/working-state/*`) with their present authority checks. Workstreams decide where things are shown and
nothing else.

## 1. What is there today

| Area | Where it lives now | Consequence |
|---|---|---|
| A workstream | A name attached to a task's display placement, in the browser's `localStorage` (`agent-connector.workspace.v1`, `Layout.tasks`). Every project also gets one default, "Task plan". [workspace.ts](../web/src/workspace.ts) | A workstream exists only while some task carries its name. It cannot be created empty, renamed or ordered. |
| A session's workstream | The owner's choice in the inspector ("Display under", `Layout.sessions`, same `localStorage`), else the one workstream of the session's current claims and reviews. | A session with no current claim or review has no workstream unless the owner picks one of the few that exist, so it lands in General sessions. |
| The grouping itself | One browser profile. | The desktop window and a paired browser disagree, and clearing site data loses it. |
| A session's project | The engine: registered folder, git working tree, and for a linked worktree the repository it was added from. [session-projects.ts](../src/session-projects.ts), [projects.ts](../src/messaging/projects.ts) | Reliable, display-only, already separate from authorization. `gitBoundary` already returns the worktree root as well as the repository, but only the repository reaches the page. |
| Subordinate sessions | The engine's hierarchy (`SessionView.parentKey`), nested by [sessionTree.ts](../web/src/sessionTree.ts). | Children follow their top session. Only top sessions are placed. |
| Planning Board | A separate top-level view (`?view=board`, [Board.tsx](../web/src/Board.tsx)) with its own top-bar button. | Two places to manage one task system. |

## 2. Workstreams

### 2.1 Records

Kept in the ledger by a new module, `src/workstreams.ts`, behind one migration. The migration number is whatever
follows main when this is built; a branch under review already uses 26.

| Record | Fields | Notes |
|---|---|---|
| Workstream | `id` (UUID), `project` (the engine's project id), `name`, `position`, `state` (`active` or `archived`), `revision`, timestamps | Unique active name per project. Archived, never deleted, so an id shown in history keeps meaning something. |
| Session placement | top session key, workstream id or "General by the owner's choice", `source`, the binding that placed it (if any), time | One row per top session. `source` is `owner`, `worktree` or `launch`. An owner row always wins and is never overwritten by the engine. |
| Worktree binding | workstream id, canonical worktree root | The owner's statement that work in this worktree belongs to this workstream. One workstream per worktree. |
| Task placement | project, task id, task `createdAt` (today's `placementKey`), workstream id, milestone label | Replaces `Layout.tasks`. A display join onto board tasks. It stores no task fields and the task system never reads it. |

The response is versioned (`schema: "workstreams/1"`), and each change carries the revision it was made against, as
task updates do.

### 2.2 Where a session is shown

Decided by the engine for each top session, first match wins. The page shows which rule applied.

1. **The owner's placement**, including an explicit "General".
2. **A verified worktree.** The session's recorded folder resolves, by the existing `.git` file → `gitdir` →
   `commondir` check, to a worktree the owner has bound to a workstream. The result is recorded when first
   verified, so the session stays put after the worktree is removed. A folder that no longer resolves is never
   matched by its path text.
3. **Launch metadata.** A session started from Agent Connector's launcher with a workstream chosen there. Recorded
   at launch. (Last phase; optional.)
4. **Current task work.** The one workstream of its current claims and reviews, as today. Not recorded: it ends
   when the work does. The owner can keep the session there, which makes it rule 1.
5. **General sessions** of the project the engine places it in.
6. **Unassigned**, when the engine names no project.

What is never used: conversation titles, session names, folder names, branch names or remotes. A worktree's folder
or branch name may be offered as the suggested name of a new workstream, which the owner edits or accepts; it
identifies nothing.

**Suggestions, never applied automatically.** When several General sessions resolve to the same unbound linked
worktree, General sessions offers "Create a workstream for this worktree". Accepting creates the workstream and the
binding in one step, and rule 2 then places those sessions. This is what empties General sessions in practice
without guessing.

### 2.3 What stays untouched

- **Authorization and ownership.** `src/workstreams.ts` imports nothing from messaging guards, claims, roles or
  billing, and none of them import it; a test asserts both directions. No agent tool, session listing for agents or
  guideline text carries a workstream. Designations stay per project. Moving a session changes no access, no claim
  and no role.
- **Native hierarchy.** Only top sessions have placements. A subordinate session is shown under its owner wherever
  the owner goes and cannot be moved separately.
- **Review provenance.** Reviews are listed from the board's records under their task, with the reviewer's key.
  Moving, renaming or archiving a workstream rewrites none of them. A session that only reviewed stays listed with
  its reviews.
- **General sessions** remains, last in each project, as the place for sessions no rule above names.

### 2.4 Owner routes and page

- `GET /api/v1/workbench/workstreams` returns workstreams, session placements with their source, task placements,
  and suggestions. Owner-only, outside the working-state namespace.
- `POST /api/v1/workbench/workstreams` with `action`: `create`, `rename`, `reorder`, `archive`, `restore`, `bind`,
  `unbind`, `place-session`, `place-task`, `import-layout`.
- Page, inside the approved design and with existing controls: a "New workstream" row at the end of a project's
  list; rename and archive from the menu the sidebar already uses for sessions; the inspector's "Display under"
  select, unchanged in form, now saving to the engine; multi-select in General sessions with "Move to"; a note on
  each session row's inspector saying which rule placed it.
- The browser's existing grouping is brought over once, by the owner's click ("Import this browser's grouping"),
  not silently: two browsers may disagree. An engine without the route leaves the page on today's behaviour.

## 3. Planning Board: what moves

Audit of [Board.tsx](../web/src/Board.tsx) against [Workbench.tsx](../web/src/Workbench.tsx).

| Function | Planning Board | Workbench today | Plan |
|---|---|---|---|
| Import tasks from a `tasks/1` file | Header button, `api.importTasks` | Absent | Same call from the Task plan header. |
| Create one task | Absent (import only) | Absent | A form in Task plan that posts a one-task `tasks/1` import. No new engine route; the engine's validation and all-or-none rule apply. |
| Edit, cancel or reopen a task | Absent | Absent | Not needed for parity. The owner route exists (`tasks`, `action: "update"`, revision-checked) and has no page. See decision 3. |
| Claim requests: approve, decline | `TaskCard` | `TaskCard` in "Board decisions" | Already at parity (same component). |
| Revoke a claim | `TaskCard` | Same | Already at parity. |
| Offers: make, withdraw, decide | `TaskOffers` in `TaskCard` | Same, plus the offer inspector | Already at parity. |
| Completion proposal: confirm, decline; reviews | `TaskCard`, `ProposalReviews` | Same, plus review history | Already at parity. |
| Progress and completion reports, evidence, notes, earlier claims | `TaskCard` | Modals and activity | Already at parity. |
| Roles and designations | `BoardRoles` | `BoardRoles` in project settings | Already at parity. |
| Project settings: agents' write mode, who may offer, review requirement, separation, trust | Editable (`setProjectMode`, `OffersSetting`, `ReviewSettings`) | Read-only text and "Manage on planning board" | Mount the same three controls in the Workbench's project settings. |
| Guidelines: list, edit, save a version | `BoardGuidelinesList` | Current text, read-only | Mount the per-project editor in project settings. |
| Operation approvals | `OperationApprovals` at the top of the page | Absent | Move with the owner's other decisions. See decision 4. |
| Columns, and the Cancelled group | Five columns plus a collapsed list | Status on each row of Task plan | Verify cancelled tasks are listed and filterable; no column view is added. |
| Tasks with no project | Shown | "No project" group | Verify. |
| Empty board | The page itself | "No tasks · Open planning board" | Replace with Import and New task. |
| Notices for an older engine | `rolesSupported`, `offersSupported`, `reviewsSupported`, restart note | Partly | Carry the same gates over. |

`TaskCard` stays the one component for owner decisions on a task. It moves out of `Board.tsx` into its own file so
the page file can go.

### Retiring the page

1. Parity first. Each row above is exercised in the Workbench against synthetic data in the existing isolated
   rehearsal (`experiments/teams-acceptance/ui-m4-m5`), and the checklist is recorded.
2. The top-bar "Planning board" button and the three Workbench buttons that open the board are removed.
3. `?view=board` opens the Workbench (`viewAt` maps it), so saved links and Back keep working.
4. `BoardPage` stays one release behind an explicit `?view=board-legacy`, as a way back, and is then deleted.
   See decision 5.

The usage-limit indicators ([Limits.tsx](../web/src/Limits.tsx), top bar and strip) are not touched; the top bar
loses one button and nothing else. The rehearsal checks they render as before.

## 4. Order of work

| Step | Content | Gate |
|---|---|---|
| W1 | Engine: workstream records, routes, migration, tests (revision conflicts, schema, the two-way import test, archived ids) | Independent review. No page change. |
| W2 | Page reads workstreams from the engine: create, rename, reorder, archive, move sessions and tasks, import the browser's grouping, fallback for an older engine | Rehearsal; visual baseline unchanged. |
| W3 | Worktree bindings, recorded verification, suggestions | Review of the verification rule in particular. |
| B1 | Project settings, guidelines editor, import and New task, operation approvals in the Workbench | Parity checklist. |
| B2 | Remove board navigation, redirect `?view=board`, keep the legacy page behind its explicit link | Owner sign-off on parity. |
| B3 | Delete the legacy page; launch metadata (rule 3) if wanted | Next release. |

W1 to W3 and B1 to B2 are independent and can be built in either order. No step deploys or restarts production;
that stays a separate approval.

## 5. Decisions for the owner

1. **Workstreams in the engine's ledger** (recommended) or left in browser storage. The ledger is what makes them
   the same in every window and lets the engine verify worktrees.
2. **A verified worktree placement is kept after the worktree is removed** (recommended), or re-evaluated each
   time, which would send finished work back to General sessions.
3. **Task forms.** New task is in the request. Edit, cancel and reopen have an owner route and no page; add them
   now, or leave them out because Shared Working State feature work is paused.
4. **Operation approvals:** in the Workbench's list of things waiting for the owner (recommended), or in Settings.
5. **Legacy page:** one release behind an explicit link (recommended), or deleted as soon as parity is signed off.
6. **Who builds and who reviews.** This proposal was written by the Claude Code session that has so far been the
   independent reviewer of the Workbench work. Whoever implements, the reviewer must be a session that wrote none of
   the change, and this document itself should be reviewed by someone other than its author.
