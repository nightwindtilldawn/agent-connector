# ADR 0010: Development coordination, CI monitoring and deployment history

**Status:** proposed, 27 December 2026. In development on `claude/devops-coordination`. Nothing here is merged or deployed.

## Context

Several agents develop this repository at once, each in a worktree of its own. On 27 December it had 206 worktrees, 464 local
branches and 114 branches with commits that main doesn't have. Four things went wrong often enough to be recorded:

- Two branches changed the same lines, and nobody knew until the second was integrated.
- Branches that each passed alone failed together. Two open branches both added ledger migration 50, for example.
- A failed CI run waited for whoever happened to look.
- Production was moved twice (`4cdbe32b`, `b3c96f7d`) with no record of who did it or on whose word.

## Decisions

**1. Three kinds of authority stay apart.**

| Kind | May | May not |
|---|---|---|
| Observation | Read Git, CI and the installation, and record what it saw against exact commits | Change anything it looks at |
| Coordination | Work out overlaps, orders, failure classes and notices, and decide what is stale | Run a project's code, or touch an agent's checkout |
| Execution | Merge in the engine's own store, run the owner's checks, and deploy or restore with an approval | Push, merge into the target branch, or start without what the owner set or approved |

**2. The project's repository is only ever read.** Trial merges, integration commits and copies of uncommitted work are written to a
bare store in the data folder. It borrows the project's objects (`objects/info/alternates`) and has its own refs, index and worktrees.
No ref, index, hook or file of the project's repository or of any agent's checkout is written.

**3. Evidence is tied to exact commits.** Merging two fixed commits always gives the same answer, so that answer is kept by the pair and never goes
stale. What goes stale is its use: a finding, an integration or a check counts only while the commits it names are still the current ones.

**4. An overlap is not a conflict.** *Overlap*: both sides touched something in common, and Git merges it. *Conflict*: Git's own merge
of these two commits fails, and the paths and reasons are Git's. An overlap never interrupts anybody.

**5. No second scheduler, message system, task list or approval.** Ownership comes from task claims and session folders. Notices are read by
pull, or go through the messenger's own engine sender, with its guards, limits, pauses and billing. Approvals are the existing
[owner-only operations](../operation-authorization.md), each bound to the digest of the exact plan. The passes run on the engine's existing timers.

**6. Monitoring asks no model.** Classes of failure come from commits, attempts, steps and the target's own results. Where those don't decide it, the
answer is `unknown`.

**7. The deployment history isn't in the ledger.** It is a small SQLite file of its own beside it, `deployments.db`. A restoration replaces the
ledger with an earlier one, and a history kept inside would lose the record of that very restoration.

**8. A deployment nobody recorded is recorded as that.** At each start the engine compares the commit it runs with the last one on record. A
difference becomes an entry with unknown attribution. Whose it was is never inferred.

**9. A restoration never discards.** The current files are moved aside and kept, a checkpoint of them is verified first, and what would be lost is counted
for the owner before they decide. An interrupted step is recovered from a journal, forward or back, by a fixed rule.

## Consequences

- Off by default, for each project. With it off, a pass is one read of the settings.
- The engine's store grows with trial merges. It is made of objects that can be recreated, and can be deleted whole.
- The store borrows objects, so a `git gc` in the project can remove a commit nobody references any more. An integration that needs one says so and is stale.
- Same limits as the rest: [everything runs as one Windows user](../operation-authorization.md#what-this-doesnt-protect-against), so this prevents mistakes, not an attack.
