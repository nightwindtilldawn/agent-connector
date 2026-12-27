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
No ref, index, hook or file of the project's repository or of any agent's checkout is written. One thing can change: Git may renew the
timestamp of a loose object the project already has, instead of storing it a second time.

**3. Evidence is tied to exact commits.** Merging two fixed commits always gives the same answer, so that answer is kept by the pair and never goes
stale. What goes stale is its use: a finding, an integration or a check counts only while the commits it names are still the current ones.

**4. An overlap is not a conflict.** *Overlap*: both sides touched something in common, and Git merges it. *Conflict*: Git's own merge
of these two fails, and the paths and reasons are Git's. An overlap never interrupts anybody. Two branches are compared as each would be integrated, on the target as
it is now. Compared as they are, one that is behind would be blamed for what the target changed since.

**5. No second scheduler, message system, task list or approval.** Ownership comes from task claims and session folders. Notices are read by
pull, or go through the messenger's own engine sender, with its guards, limits, pauses and billing. Deployments and restorations are
[owner-only operations](../operation-authorization.md), each bound to the digest of the exact plan. Approving a proposed resolution of a merge conflict is
the owner's decision on a record, like accepting a proposal: all it allows is using that commit in the next integration. The passes run on the engine's existing timers.

**6. Monitoring asks no model.** Classes of failure come from commits, attempts, steps and the target's own results. Where those don't decide it, the
answer is `unknown`. Corrections are bounded by a count that only grows. It goes on when a check that was corrected fails again, so two failures can't take turns for ever.

**7. The deployment history isn't in the ledger.** It is a small SQLite file of its own beside it, `deployments.db`. A restoration replaces the
ledger with an earlier one, and a history kept inside would lose the record of that very restoration.

**8. A deployment nobody recorded is recorded as that.** At each start the engine compares the commit it runs with the last one on record. A
difference becomes an entry with unknown attribution. Whose it was is never inferred. The owner can state it later, and it is shown as their statement.

**9. The engine plans, and a command outside it carries out.** The engine works out a plan from what it reads itself: both versions, their ledger schemas, the pull requests in between, the checkpoint
and what would be lost. A session or the owner can ask for a plan, and none is carried out before the owner approves that exact plan in the desktop app. The
command that does it copies itself out of the installation first (`src/deployment/` uses nothing but Node), because it replaces the installation's code, and an earlier version may not have this feature.

**10. The order makes every interruption safe.**

| Step | Deployment | Restoration |
|---|---|---|
| 1 | Check, and rehearse the ledger's upgrade on a copy with the new version's own code | Check, and open a copy of the checkpoint's ledger with the former version's own code |
| 2 | Stop, take the engine's lock, make a checkpoint of everything and verify it | The same: what is there now is kept too |
| 3 | Move the code | Move the code |
| 4 | Start: the new version upgrades the ledger | Replace the ledger, in one rename, and the settings. Then start |

- An earlier version refuses a newer ledger. So stopping between steps 3 and 4 of a restoration leaves something that won't start, never something that damages data.
- The ledger is replaced by renaming a finished, verified copy over it, so there is no moment without a whole ledger.
- Until the new version has opened the ledger, or the ledger was replaced, an interrupted run is undone. After that it is finished. Nothing else is ever done by itself:
  a deployment whose checks fail afterwards stays as it is and offers the restoration, which needs its own approval.
- The engine doesn't start while a run is unfinished. It names the command that settles it.

**11. A restoration without data loss comes first.** If the former version can read the ledger as it is now, only the code goes back. Otherwise the plan counts, table by table, what was
added and changed since the checkpoint, and the owner sees that before they decide.

## Consequences

- Integrations and trial checks run the project's own commands with the owner's rights, as any session here can. Only the owner sets those commands, in Settings.
- Git 2.45 or later is needed. An older one is named, and nothing runs.
- Off by default, for each project. With it off, a pass is one read of the settings.
- The engine's store grows with trial merges. It is made of objects that can be recreated, and can be deleted whole.
- The store borrows objects, so a `git gc` in the project can remove a commit nobody references any more. An integration that needs one says so and is stale.
- Same limits as the rest: [everything runs as one Windows user](../operation-authorization.md#what-this-doesnt-protect-against), so this prevents mistakes, not an attack.
