# ADR 0010: Development coordination, CI monitoring and deployment history

**Status:** on `main` since [#319](https://github.com/nightwindtilldawn/agent-connector/pull/319), 29 December 2026. Off by default. Proposed on 27 December 2026.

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
stale. It names trees that only the store has in which the merge was made, so it is kept for that store: another project's, also a clone with the same commits, asks its own. What goes stale is its use: a finding, an integration or a check counts only while the commits it names are still the current ones. That is
compared where a result is used or shown, with what the last look found, whoever looked. Waiting for a pass to mark it outdated would show the old one meanwhile.
What a look found, the target's commit included, is in the ledger, so the next engine knows it too. Once Settings say something else of the target, also when they name none any more, no result counts before a look has found which branch that is.

**4. An overlap is not a conflict.** *Overlap*: both sides touched something in common, and Git merges it. *Conflict*: Git's own merge
of these two fails, and the paths and reasons are Git's. An overlap never interrupts anybody. Two branches are compared as each would be integrated, on the target as
it is now. Compared as they are, one that is behind would be blamed for what the target changed since.

**5. No second scheduler, message system, task list or approval.** Ownership comes from task claims and session folders. Notices are read by
pull, or go through the messenger's own engine sender, with its guards, limits, pauses and billing. Deployments and restorations are
[owner-only operations](../operation-authorization.md), each bound to the digest of the exact plan. Approving a proposed resolution of a merge conflict is
the owner's decision on a record, like accepting a proposal: all it allows is using that commit in the next integration. The passes run on the engine's existing timers.

What a session may do and see goes by what is its own now: the branches it has, and those of the tasks that its live leading role reaches. It sees an integration, what its checks said and a proposed resolution only if one
of the branches in it is among those. It starts an integration of several branches if it leads all of them, or, where nobody leads any of them, if a finished branch of its own is one of them. Its own branch alone it can always check.
Whatever takes a while, as Git does, is followed by the same questions where the answer is written: whether the session still works in this project, whose the branches are, who leads, and whether the commits are still the current ones.
What an integration is made from and what its result is known by are read at one moment, after the last wait. Otherwise a dependency declared in between would be in the one and not in the other.
Nothing one project found counts in another, not even with the same files: a check that passed there, or a finding that was told there.
A finding can wait for hours before its session reads it. So whom it concerns is asked when it is written down, and again when it is counted, handed over or sent as a message, up to the last look before the message leaves.
Whether it is still so is asked at the same moments: what is known to be old, or can't be judged since the owner has just chosen another target, is kept back until a look settles it.
An owner's approval counts for the commits it was shown with, so the branches are looked at first, and what it starts by itself holds to the same.
One that has become somebody else's is dropped unread, and whoever has the branch or leads by then finds it in `status`. Another project's integration is as unknown as one that doesn't exist.

What the owner allows is asked in the same way, since a pass can take a while: before each session is woken and again before its message leaves, before each request to GitHub and each rerun, with nothing to wait for in between. For an integration that is running it is asked as soon as the settings are saved, and at each turn of the timer, also while a pass is waiting for something.
Turning a setting off therefore holds for what is under way. Only a request that has left already is still answered. A finding whose message was stopped isn't lost: its session reads it in `status`. A session that works in another project for now isn't woken at all, since it could read nothing of it there.

**6. Monitoring asks no model.** Classes of failure come from commits, attempts, steps and the target's own results. Where those don't decide it, the
answer is `unknown`. That a check failed and that somebody has to correct it are told apart: one that no branch is the cause of is still shown as failed. A branch
without a commit of its own has no checks of its own, and the target's aren't shown as if it had. Corrections are bounded by a count that only grows. It goes on when a check that was corrected fails again, so two failures can't take turns for ever.

**7. The deployment history isn't in the ledger.** It is a small SQLite file of its own beside it, `deployments.db`. A restoration replaces the
ledger with an earlier one, and a history kept inside would lose the record of that very restoration.

**8. A deployment nobody recorded is recorded as that.** At each start the engine compares the commit it runs with the last one on record. A
difference becomes an entry with unknown attribution. Whose it was is never inferred. The owner can state it later, and it is shown as their statement. What no engine ever ran can't be seen: a version that was installed and
replaced again between two starts leaves nothing. A history that can't be read stops no engine: that run just isn't on record, and the page says why.

**9. The engine plans, and a command outside it carries out.** A plan is worked out from what is read there and then: both versions, their ledger schemas, the pull requests
in between, the checkpoint and what would be lost. It changes nothing. The command that carries one out (`src/deployment/run.ts`) first copies itself out of the installation, because it
replaces the installation's code, and an earlier version may not have it. It uses nothing but Node.

An approval is for one plan, by its digest, and is used once. A request comes from a program that holds only the hook key, so the engine finds the plan in the history itself and refuses one it
doesn't know, one that says something else, and one with something in its way. The page shows that plan, and not the requester's words. The approval is spent in the ledger, and again in the history:
a restoration brings an earlier ledger back, and an approval spent since must not be good a second time.

**10. No engine starts before everything belongs together.** Every version since 5 December 2026 takes the lock `engine-lock.sqlite` before it opens the ledger, and ends if it can't. While a run isn't
finished, that file holds words instead of a database. So whichever version is started, by whatever way, from whichever folder, it ends there. This needs no running program: a killed command or a power
cut leaves the gate closed. This version shows the words, which name the command that settles it. A version from before that day can't be kept out, so nothing goes back to one.

| Step | What it does | Cut short after it |
|---|---|---|
| `prepare` | Installs the packages in a folder beside, if they change | Undone |
| `stop` | Ends the engine, and closes the gate. Then what was approved is checked again: the versions, the settings files and the checkpoint | Undone |
| `checkpoint` | Copies the ledger, the settings, the keys and the clients' helpers, and names the digest of each. Records what the live files that this run goes by are | Undone |
| `stage` | Restoration with data: prepares the ledger and the settings to go back to in a folder of the run's own, has the version open a copy of that ledger, and counts the loss again | Undone |
| `upgrade` | The ledger stays: tries the version again on a copy of the stopped ledger, also where the plan's try changed nothing. If it removes or rewrites something the plan didn't say, the owner is asked again | Undone |
| `packages`, `code` | Two renames, and Git's own checkout | Undone |
| `data` | Restoration with data: moves the ledger, and then the settings that were asked for, to the run's folder and gives the prepared ones their place. Then it compares what it moved | Undone |
| `start` | Compares everything once more, opens the gate and starts the version. It is recorded first | Undone before the gate is open. Finished after it |
| `verify` | Looks at the version, the schema, the ledger and that it answers | Finished |

- **Opening the gate is the one thing that can't be taken back.** Until then a restoration is undone like a deployment: what it moved goes back to its place, whatever became of any checkpoint.
- **No file of the owner's is written over** (`src/deployment/place.ts`). What is there is taken away by one rename and looked at after that. So a write that came at the last moment, or while a file that another program had open was waited for,
  is in what was taken, and goes back with it. A file gets its place by a second name, which Windows refuses where one is. That needs a drive with NTFS, and a run finds out before it moves anything. What was replaced stays in the run's folder.
- **A file is known by what it is, and not by what is in it.** The drive has a number of its own for each file, and a file made anew gets another one. The number of the prepared file is put on record as the file gets its place, and only a file with that number and those bytes is taken away again when the run is undone. So one that was put back already, or that somebody made since, stays where it is, also with the very bytes of the approved one, however often putting back is cut short.
- **No engine gets a file that has a second name, whoever gave it.** Whoever has the file open by the other name would write into it unseen, and SQLite warns of a ledger with two names. The name in the run's folder is taken away before the run goes on, there and back. Windows keeps it while another program has the file open: that is waited for, and if it takes too long the run is undone, or the gate stays closed.
- **There is one way to open the gate**, for the approved version, for the former one and for "leave it as it is". In that very moment it asks the drive how many names each file has that goes with the version: the ledger and `kept-records.db`, with what SQLite has beside them, and the settings that go back. A name that somebody else gave is never taken away. Where a restoration had put another file in place, the former one goes back under its one name. Otherwise nothing starts until that name is gone, and the command says how to find it. A file that had two names before is named in the plan, before anything stops. Settings that don't go back aren't part of this: how the owner keeps them is their own business.
- **What SQLite left beside a database belongs to that one.** An engine that is killed can leave a journal beside the ledger or beside `kept-records.db`. Beside another file of that name it would be written into that one. So it is settled right after the stop, before anything is copied, and nothing gets its place while such a file is there.
- **What can't be taken back is done on what was just looked at.** The gate is opened only if none of the files it depends on was touched since the last look began: the ledger and `kept-records.db`, what SQLite has beside them, the settings that go back, this run's checkpoint, Git's own files of the checkout
  and every file of the version. Otherwise all of it is looked at again. That goes for the way back too: the version from before is started only if it is what is installed, with a ledger it can read. What runs then is looked at once more, and is on record.
- Each step is recorded before and after it. The next command reads where the last one came to. For each point it is known which version, which files, which ledger and which settings can be there: the former, the approved
  one, or files that are partly either while Git is at it. That is compared before anything is put back, before anything is finished, and before the gate opens. If anything else is there, somebody changed something: then
  nothing is started or reset, and the owner looks first (`recover --as-it-is`). Their word that all of it stays is for what they were told of: the gate is opened only if none of the ledger, the settings that go back and the version's files was touched since. A file that nobody here wrote is never overwritten or removed.
- The gate keeps engines out, and no other program. While the owner is asked again, which can take any time, somebody can write the ledger or a settings file with another tool. So everything after the stop goes by the checkpoint made there: what is
  asked, what is tried and what is prepared. The live files it goes by (the ledger, `kept-records.db` and the settings that go back) are compared by their digests after every wait, once they were moved, and right before the gate is opened. The installation is looked at too. Where one
  was written, everything is put back but theirs. Where theirs is in the place of a file that was moved already, it stops: once they have moved their file out of the data folder, the next command puts the former one back.
- The same goes for what a run reads of a checkpoint and for what it prepares from one. The digests are those of the checkpoint's own list, or are taken before the version is tried. Each file is compared before and after it is used, after every wait, and as it gets its place.
- The checkpoint that a run makes after the stop is the way back once the gate was opened. It is read again in full right before that, and where it can't be used the run is undone. Damage that is seen only after that ends the run as failed, with the reason: a run is done only where there is a way back.
- What remains is the moment in which the files are seen to be untouched and the gate is opened: about 0.1 s for all 1,472 files of this repository, and next to nothing for Git's own and the ledger, which come last. A program that writes without Windows changing the file's time isn't seen either. And the packages that a version brings are installed while the engine still runs, and aren't compared again before they take their place.
- A plan is for one installation, and only that one carries it out. The engine that answers afterwards must be of that installation: its command line says so, or else the record of its own start.
- What is recorded between the plan and the stop would be lost too. After the stop nothing writes any more, so the loss is counted once more. If it is another one, the owner is asked again about exactly that. Without a yes, everything goes back to how it was.
- A deployment whose checks fail afterwards stays as it is and offers the restoration, which needs its own approval. Nothing is ever restored by itself.

**11. A restoration without data loss comes first.** If the former version can read the ledger as it is now, only the code goes back. Otherwise the plan counts what was added, changed and deleted since the checkpoint,
by kind of record, and names what is read again by itself. "Read again" is said only of what an agent's own log has. Settings files stay as they are, unless the owner names one: the plan then holds the digest of
the file it replaces, and one that was changed since isn't replaced. Keys never go back: an earlier one would let in who was shut out since.

An upgrade can lose records too. A plan of a deployment upgrades a copy of the real ledger, compares every row before and after, and says which kinds of record the upgrade removes or rewrites.
The approval is for exactly those rows, by a digest of them. The try is always made again after the stop, also for a version with the same schema, and if it is other rows, the owner is asked again and shown the new try.

Agents at work add turns and usage all the time. Asking again about each would never end, so for these the plan says that whatever comes until the stop is part of it, also where nothing has come yet.

**12. An earlier ledger brings content back, and no authority.** A plain copy of an earlier ledger would revive a revoked permission, a spent approval, a paid charge and a message that was sent. So the ledger that is put
in place is made from both, table by table (`src/deployment/reconcile.ts`):

| Rule | What it means | Examples |
|---|---|---|
| `stays` | Exactly the rows there are now | Approvals of operations and their steps, billing, the audit log, revoked access, receipts, every id that was given once, what a team run's engine did without asking, and a run's history: what became of it, who had a part in it, and the generations by which a reading of it is known to be old |
| `as now` | Rows that were there then and still are, in their present state. A standing permission allows no more than it did then | Permissions, messages and their delivery, tasks, claims and reviews, team runs, Shared Memory, branches |
| `as then` | The checkpoint's | Sessions, turns and usage, which are read again from the agents' logs, and workstreams |

What was made since the checkpoint is gone from a table of the second and third kind, and the preview counts it. A new table fails a test until it is named there with what becomes of it. The rules go by how a name begins, so without that it
could fall under one that nobody chose for it. Team is paused after such a restoration, until the owner goes on. What runs and a project coordinator were allowed without asking stays on record and ends, so that nothing acts on it until the owner allows it again. So does a delegation to create workers, with every request and start a leader made under one: a session that was started outside is there whatever the ledger says, so it still counts against a new delegation and the same request starts nothing again ([delegated workers](../team-workers.md#after-going-back-to-a-checkpoint)).

Rows of the three kinds refer to each other, and one that goes is made good in those that stay:

- **What was widened since goes back, and what was narrowed since stays narrow.** The owner can change how much a permission allows in the same row: whether an agent also contributes to shared memory, whether another project may answer, how many turns a run has, what may be spent and from where. After a restoration it allows what both allow (`src/deployment/allowed.ts`), and never less than was used. Two that can't be compared, as with other check commands, another profile or another audience, leave neither. The rules for spending are records that stay, and this holds for them too, also where a provider has no rule of its own.
- **A bar holds if it was there then or is there now.** Lifting a revocation, "always ask" for two sessions, an unregistered folder or a session's exclusion from trust was a permission, given since. So was going on with a paused run, and showing agents a workstream that was hidden from them. What the owner wrote for them about the workstream is content, and is the checkpoint's.
- **A decision on one thing stays as it was decided.** A message that was let through, a plan, a claim or an operation that was approved is no standing permission: it is for one thing, and is used once or not at all. A finding that the owner cleared is one, too.
- **A task that was given to somebody else since waits for the owner** (`src/deployment/tasks.ts`). Between a worker then and another one now nothing is allowed both times, and neither is chosen here. The name that is there now stays, or the one from then where it was cleared, and the task gets a new revision, as when the owner changes it. No approval covers that, so nobody is offered it until the owner approves it as it stands. A project can let sessions begin without asking. There a task is one session's when it is offered to it, when a run names it, or when it has begun. If a session could begin it afterwards that couldn't then, or can't now, the task is set aside with a written reason, and nobody begins until the owner opens it. That another one is named for it is no exception. Nor is work that was let go since: while it went on nobody else could begin, and nobody decided who comes next. Who had begun then and still has the task goes on. The task itself is as it is now, also where the owner has opened it or moved it to another project since. Another reviewer, or a completion that was the owner's to confirm then, is the owner's to confirm again. And a task that was given to another workstream, or given back to the project, is suspended there until the owner gives it to one.
- **What was for one folder isn't for another one at its path.** Where another folder was found there since, sessions aren't organized, and none is placed by what was decided for the first.
- **No row brings a grant back.** A record that stays can refer to a permission that was given since, as the history of a project's trust does. The record then goes with the permission, as when the owner ends it. A test names the records for which that is meant. Content, such as a workstream, is brought along.
- **Nobody leads by a role that is gone.** A run whose leader was named since the checkpoint has no leader, as when that role ends, and the owner names one. A session is in no run that it has no part in any more, and so it can take part in another.
- **What was read before is old.** Every project with runs beside each other gets a new generation, so no form or tool call that was prepared before the restoration is carried out after it, also where the same leader is there again.

An approval isn't given back either. A run whose plan was approved since the checkpoint keeps that approval and has none of the tasks it made, so it can't go on. The owner stops it and starts another one.

An earlier version may have no table or column for something that stays, such as a retry that was made. The ledger it gets can't hold that, so it is put aside in `kept-records.db` beside the ledger, and the plan says so. The
next version that has a place for it brings it back at its start, in one transaction and before anything is allowed by it. A version that has a place for some of the columns brings back those, and the others wait on. If that fails, the version doesn't start.

### The project coordinator's seven tables

What the coordinator of [ADR 0012](0012-project-coordinator-and-team-conversation.md) may do, did and asked is in seven tables. They don't get one rule: three of them hold more than one kind of thing. `test/coordinator-rollback.test.ts` plays each case with the engine's own code and scripted sessions.

| Table | What it is | In a restoration | Why | Tested by |
|---|---|---|---|---|
| `team_coordination` | The owner's authority for the coordinator, each change a new revision. A grant, and the record that acts refer to | `stays`, and every revision that is still open ends. The role it names comes along as one that is over | Forgotten, its number would be given again, and old acts would count under new terms. Kept as it is, one given since the checkpoint would allow acts nobody approved for this state | Grants on both sides of the checkpoint, a withdrawal and a removal since, a coordinator appointed since |
| `team_coordination_acts` | What it did, by request id, and what it used up of its cap | `stays` | A request that is made again is answered from here and not carried out a second time. A cap that was used stays used | The same request again, from before and after the checkpoint. The engine killed in the middle of an act |
| `team_coordination_approvals` | Which workstream's plan it approved | `stays` | Who approved takes no part there, also where the plan's tasks went back | A leading role for the one who approved is refused. One that an earlier version gave it ends when the approval comes back, with every other part it was given there |
| `team_coordination_parts` | Who has or had a role for a workstream | `stays`, and those who are known only by claims, reviews, names on tasks or the history of a run that go are written down here first | Who took part approves no plan there. The ledger reads that from claims, reviews and names too, and those made since are gone | Four sessions that took part in four ways since the checkpoint, and three that were named only for a while in a run that is gone. None may approve, and one that took no part may |
| `team_escalations` | What it asked the owner for: more turns, or a decision | `stays`, the open ones too | A request is decided once. An open one changes nothing without the owner, and one for a run that is gone can only be declined | Accepted since, open since, and for a run that was started since |
| `team_priorities` | The order of workstreams, and where the current rotation began in the message journal | `as then`, with the beginning no later than the journal's end | An order is content, and names workstreams that go back too. Past the journal's end nobody would count as served, and the first workstream would get every turn | The order changed since, with a new workstream and a journal that got shorter. Every workstream still gets its turn |
| `team_turn_revisions` | One number for each project, by which a limit that was read is known to be old | `stays`, one step up. A project whose runs are older than this table gets its first number | Other runs are there than when somebody read it. A form from before mustn't be saved after it | The owner's form and a move from before. A project whose first run came since, and one whose runs an earlier version began |

- **How much was used stays used.** Turns and limits are in `team_runs`: what was used is `as now`, and a run has no more turns than both then and now. So of a move since the checkpoint, what one run gave away stays given, and the other doesn't have it. A run that was started since is gone with its turns. They return to nobody, so a project never has more than before, and may have fewer until the owner gives it more.
- **An old reading of the order needs no guard of its own.** Every act names the authority it was read under, and that one ended.
- **A version without the tables** gets a ledger without them. All of it but the order waits in `kept-records.db`, with the role the authority names, which that version doesn't take in though it has a table for roles. The next version that knows them brings them back as they were, ended and one step up.
- **What that version allowed meanwhile** can contradict them: it doesn't know that who approved a workstream's plan takes no part there. So when the approvals come back, and before the engine does anything, whatever part such a session has in that workstream ends: its leading role, its claims, reviews and open offers, and its name on tasks of a run that isn't over. Its run waits for a leader the owner names. Nobody else gets more by that: where sessions begin without asking, a task that nothing reserves any more is set aside until the owner opens it, and one that lost its reviewer is the owner's to confirm. The audit log says so. Its parts elsewhere stay.

## Consequences

- Integrations and trial checks run the project's own commands with the owner's rights, as any session here can. Only the owner sets those commands, in Settings.
- Git 2.45 or later is needed. An older one is named, and nothing runs.
- Off by default, for each project. With it off, a pass is one read of the settings.
- The engine's store grows with trial merges. It is made of objects that can be recreated, and can be deleted whole.
- The store borrows objects, so a `git gc` in the project can remove a commit nobody references any more. An integration that needs one says so and is stale.
- A dead virtual machine or disk isn't covered: the checkpoints are on the same computer.
- Same limits as the rest: [everything runs as one Windows user](../operation-authorization.md#what-this-doesnt-protect-against), so this prevents mistakes, not an attack.
