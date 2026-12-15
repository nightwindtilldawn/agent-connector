# Leader and Reviewer scope in Workbench

## Visibility

Responsibilities distinguishes the claim holder, independent reviews, historical verdicts and project designations. A recorded role is not proof that its holder is currently eligible. Grant details are owner-only. A session can see its own applicable assignments through the existing task tools.

## Owner actions

- Open **Workstream roles** in the workstream inspector to choose an eligible session, preview the exact role and scope, then confirm. A workstream can have one Leader and multiple Reviewers. Check the affected offers and reviews before replacing or removing a designation.
- Open **Delegated to** in the task inspector to change who may offer and review a task. Resolve open claims, requests, offers, proposals and reviews first. Changing the delegation creates a task revision even if the task text stays the same.
- Tasks start in Project scope. Only one scope applies at a time. A workstream without a Leader or Reviewer never borrows one from the project. Existing project grants continue to apply to Project tasks. Placement, archive visibility, Git bindings and session movement do not grant authority. Use the existing project controls for project designations.
- Preview and confirmation are separate owner actions. If a preview expires or a competing change invalidates it, review a fresh preview. An older engine cannot accept the scoped operation as a project grant.

A Leader offers work under existing policy. A Reviewer provides a verdict under the existing independence and trust rules. Only the owner confirms completion. Removing a designation ends its open authority. A recorded verdict remains evidence and is evaluated under current confirmation rules for its proposal and revision.

## Recovery

Suspend responsibilities before archiving a workstream with active delegations or roles. Suspension ends scoped grants and open offers, closes requests and reviews, makes pending proposals stale and preserves the history. A holder may leave a note without extending the suspended claim or release it. The owner can revoke it. Ordinary access and lapse limits still apply.

A temporary identity failure blocks new scoped authority, proposals, confirmations and delegation changes, including return to Project. It does not erase the grant or prevent an independently authorized current claim from renewing on a progress report. Owner withdrawal and revocation remain available. If the engine cannot verify scope on a retry it withholds the prior success without applying the write again. Check current task state before retrying.

Confirmed project root or common Git metadata replacement, unregistering a project or turning off its work settings ends the affected scoped authority. Recheck project identity and eligibility, resolve remaining work, explicitly choose Project or an active workstream for each suspended task, and grant roles afresh. An unregistered project must be verified again before returning a task to Project or transferring it. Until then the task stays suspended. Reopening, renaming or moving a workstream cannot revive an old authorization.

## Release checks

The visibility stage requires no migration. Migration 33 follows schema 32 on main at 5e0a8bd. It keeps every existing designation at Project scope, creates no new grant and initializes task scope to Project. Recheck the sequence if main advances. Back up the matching ledger before deploying. Older engines refuse the upgraded ledger. Restoring a pre-upgrade snapshot alone loses later writes, so account for those before any rollback.

Run `npm run check` and `npm run build:web`. For isolated owner controls, follow the private rehearsal in `experiments/teams-acceptance/ui-m4-m5` with `--workspace --roles` on preview and `--roles` on check-workstreams. It uses a seeded designation and closed synthetic sessions. The owner route test exercises designation of an eligible synthetic session. Neither test grants a real session authority.
