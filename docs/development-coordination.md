# Development coordination

**Status: in development on `claude/devops-coordination`, off by default. Not merged, not deployed.** The decisions and their
reasons are in [ADR 0010](adr/0010-development-coordination.md).

## What it does

| Mode of a project | What happens |
|---|---|
| **Off** (the default) | Nothing. A pass is one read of the settings |
| **Watch** | Agent Connector looks at the project's branches and checks, and shows the owner what it found. No agent hears of it |
| **Coordinate** | The same, and the sessions concerned and the leader are told. They can register branches and start integrations |

- **Conflicts.** Every 20 seconds it reads the project's branches and worktrees, uncommitted work included, and asks Git whether each pair can be merged on the
  current target. Overlaps that Git merges are shown and interrupt nobody. A conflict is told once to each of the two sessions and to the leader, with the paths, the reason and the order to go in.
  A session that leads a workstream, or that stands in for the leader of one run, hears and sees that part only, and combines only branches that are all its own to lead.
- **Integrations.** Finished branches are combined with the target in a checkout of the engine's own, in an order that keeps dependencies, and the owner's checks run on the result. If a check fails, the branches at fault
  are found by trying smaller combinations. The result names the exact commits and tree, and is outdated as soon as one of them moves.
  A session starts one if it leads all the branches in it, or, where nobody leads any of them, if a finished branch of its own is in it. Those whose branch is in it, and those who lead one of them, see it.
- **Checks.** GitHub Actions and the integration's own checks are followed for each branch's exact commit. A new failure goes to the session that has the branch, with what the log names. An infrastructure
  failure is run again a limited number of times. What also fails on the target isn't the branch's. After three corrections that don't help, the owner and the leader hear of it once and the worker is left alone.
- **Deployments.** Every version that runs is on record, with who put it there and on whose approval, or that nobody recorded it.
- **Restorations.** The plan says beforehand what would be lost. The owner approves that exact plan in the desktop app.

Nothing here pushes, merges into the target branch, or writes into a project's repository or an agent's checkout.

## For agents: the `development` tool

It is offered only while some project coordinates. `list_tasks` says in that project how to take part, and how many news are waiting.

| Action | For |
|---|---|
| `status` | Your branches, what they meet, their checks, the order to integrate in, and your news |
| `register` | "I work on this branch", with the branches it depends on and the task it is for |
| `complete` / `reopen` | The branch is finished at exactly this commit, or it isn't any more |
| `release` | You no longer work on it |
| `integrate` / `result` | Combine finished branches, and read how that went |
| `resolve` | Propose a commit that settles a merge conflict. The owner decides on it |

## For the owner: deployments from the command line

```powershell
node src/deployment/run.ts plan --to <commit>            # what a deployment would do. Changes nothing
node src/deployment/run.ts plan --back <deployment>      # what going back would do, and what would be lost
node src/deployment/run.ts carry <plan>                  # waits for the owner's approval in the desktop app, then does it
node src/deployment/run.ts recover                       # finishes or undoes one that was cut short
node src/deployment/run.ts history                       # what is on record
```

## On the page

Three lines, **Conflicts**, **Checks** and **Integration**, stand in Team's overview and in the Workbench's Project details. **Open development…** shows what they come from. Deployments are shown in the project that Agent Connector itself is installed from.

| | |
|---|---|
| ![Project details](screenshots/development-project-details-light-1440.png) | ![A conflict before anything was committed](screenshots/development-conflict-light-1440.png) |
| ![Two branches that pass alone and fail together](screenshots/development-integration-failed-light-1440.png) | ![What going back would lose](screenshots/development-going-back-light-1440.png) |

More of them, dark and narrow, are in `docs/screenshots/development-*.png`. `node experiments/development/pictures.ts <folder>` takes all of them from the rehearsal, and checks that nothing is wider than its window and that every control has a name.

## Checklist

**Not started**, **in progress**, **built** (its tests pass here), **reviewed** (an independent reviewer approved it).

| Feature | Code | Status |
|---|---|---|
| Conflict detection | `src/development/git.ts`, `branches.ts` | reviewed at `499bbbe1`. Whose project an answer and a registration belong to was corrected after the thirteenth review, and reviewed at `eb954026` |
| Integration manager | `src/development/integration.ts` | reviewed at `942eb72d`. Who may start and settle one was corrected after the tenth and eleventh reviews, when it ends and which project it belongs to after the twelfth and thirteenth, what its order is made from after the fourteenth, when an earlier one is given again after the fifteenth, and what an approval counts for after the sixteenth. Reviewed at `f0cee5ec` |
| CI monitoring | `src/development/ci.ts`, `ci-rules.ts`, `ci-github.ts` | reviewed at `499bbbe1`. That a setting which is turned off holds for the pass under way was corrected after the twelfth and thirteenth reviews, and reviewed at `eb954026` |
| Deployment history | `src/deployment/history.ts`, `engine.ts` | reviewed at `499bbbe1` |
| Rollback | `src/deployment/checkpoint.ts`, `plan.ts`, `carry.ts`, `place.ts`, `reconcile.ts`, `kept.ts`, `gate.ts`, `run.ts` | reviewed at `7f2a14dc`, after the findings of ten reviews were corrected. Which records a restoration keeps (`reconcile.ts`, `kept.ts`) was corrected once more after the eighteenth review, and that waits for one |
| Engine, agent tool, routes | `src/development/development.ts`, `notices.ts`, `tool.ts`, `api.ts`, `src/deployment/page.ts` | reviewed at `499bbbe1`. What a session sees and hears, and when it is woken, was corrected after the tenth to thirteenth reviews and the sixteenth, and reviewed at `f0cee5ec` |
| Page | `web/src/Development.tsx`, `Deployments.tsx`, `development-view.ts` | reviewed at `499bbbe1`. Pictures in `docs/screenshots/development-*.png` |
| Acceptance rehearsal | `test/development-rehearsal.test.ts` | reviewed at `499bbbe1`. 17 steps, with the engine started again after each |

## Reviews and checks

As of 28 December 2026. **The eighteenth review approved every part at `868479d6`.** Which records a restoration keeps was corrected after it, and the verdict on that is on the pull request. The first six reviews are by one Codex session, the next three by a second, three more by a third and the last six by a fourth. Neither of those had seen the code before. All are read-only.

| Reviewed commit | Verdict | What followed |
|---|---|---|
| `dce795be` | Changes needed, 18 findings | Corrected by `9db65c21` |
| `b41f297f`, all parts but the page and the rehearsal | Changes needed: B1, B2, C1 to C4, D1 (high), E1 to E3 (medium). It would not close all 18 earlier ones because of these | Corrected in `ca68fd84` to `201b56da`, each with a test or a repeated experiment |
| `201b56da`, with the page and the rehearsal | Approved: the engine's wiring, the earlier corrections of the experiments, and the rehearsal, which it ran itself. Changes needed: 5 high, 2 medium and 2 on the experiments' descriptions | Corrected in `22ef8fe3`, each with a test or a repeated experiment |
| `499bbbe1`, with main at `68099aad` | Approved one by one: conflicts, integration, CI monitoring, deployment history, wiring, page, rehearsal, and the experiments' methods. Changes needed: 3 high in recovery, all about what is written between the stop and the start, and 2 numbers in this document | Corrected in `6f5976e1` and `11df6b64`, with 8 tests and the experiment `rollback.ts meanwhile` |
| `0b0401a4` | The three of the fourth review are closed. Changes needed: 2 high in recovery (what is read of a checkpoint, and what was prepared, could be changed while the owner is asked), 3 medium (Git's lock in a linked worktree, a target that is found by itself again, and what the experiment `meanwhile` counted) | Corrected in `e3255ed9`, with 4 new tests, 1 extended one, and the experiment `rollback.ts inside` |
| `942eb72d` | Integration approved. The five of the fifth review are closed. Changes needed: 1 high in recovery (the checkpoint that a command makes could be damaged before the only other copy was replaced), and 2 on what this document concluded from the experiments | Corrected in `2e67f404` and `ca9a4816`, with 4 new tests, and `rollback.ts inside` now looks whether the way back can be used |
| `5bad005e`, all of it, by the second session | Approved: the merge with main's Workbench. No separate finding on approval binding, opt-in, isolation of integrations, CI monitoring or migration 52. Changes needed: 3 high in rollback (a rename that is tried again acted on old checks, files prepared beside the live ones could be changed or a stranger's overwritten, and on the way back the gate was opened without a last look), 1 medium on what the experiment `inside` judged, and the documents that said otherwise | Corrected in `a44ee653`, `f3b60bd4`, `d647139a`, `f30266e0` and `6b47801a`: no file is written over any more, and opening the gate is the only step that can't be taken back. With 12 new tests, one more point at which a test kills it, and the experiments `rollback.ts held`, `looks` and `returns` |
| `e934cac8`, all of it, by the second session | Approved: the merge with main's #324 and #325. No separate finding on desktop authority, approvals that are used once, or migration 52. Changes needed: 2 high in rollback (undoing a restoration that was cut short while it was undone could take the owner's setting away, where it had the bytes of the approved one, and "leave it as it is" opened the gate although the ledger or a setting had changed while the owner was asked), 2 medium (a settings file in a folder couldn't go back, and the experiment judged the way back only by its commit and schema), and the documents that promised more | Corrected in `0cc2fc2c`, with 2 new tests and 1 extended one, a stricter judge in the experiment, planted faults that it has to find (`rollback.ts controls`), and the experiment `rollback.ts again` |
| `fdacce2f`, by the second session | Approved: the experiments with their planted faults, what authority a restoration leaves, migration 52, these documents, and the merges before. The findings of the eighth review are closed. Changes needed: 1 high in rollback (the prepared ledger kept a second name in the run's folder until the gate was open. Where another program had it open by that name the name stayed, and nobody was told) | Corrected in `3086980c`: which file was put in place is on record by the drive's number of it, the second name has to be gone before the run goes on, there and back, and the gate opens only where there is none. With 3 new tests and the experiment `rollback.ts names` |
| `7ff49af1`, by the third session | Approved: the merge with main's #322. Changes needed: 1 high in rollback (the gate was opened on a file to which somebody else had given another name, since only the run's own two names were looked for), 1 high on who starts an integration (any finished branch of its own let a session combine others' branches, where nobody leads those), 3 medium (a session saw integrations it has no part in, a resolution was written although its session's part had ended while Git worked, and the experiment `names` passed where nothing had come up) | Corrected in `2573385a`: one way to open the gate, which counts the names the drive has for each file; one rule for what concerns a session, asked where it acts, reads and writes. With 2 new tests and 2 extended ones, each of which fails on `7ff49af1`, the experiment `rollback.ts linked`, and in every part of `rollback.ts` a claim of what has to have come up. Reading the code again for it found one more, corrected after it: a journal that a killed engine left beside `kept-records.db` would have been written into the file that a restoration puts there. With a test that fails on `7ff49af1` too |
| `7f2a14dc`, by the third session | Approved: rollback, the rollback experiment within its documented limits (it didn't make all 16 parts again), and the merges with main's #328 and #326. Changes needed, 2 medium, both on what a session learns: a finding written down for it was still handed over after it had stopped leading or given its branch away, and a session that proposed a resolution for another project's integration was told when that one was out of date | Corrected in `68d7da62`. Reading the code again for the same mistake found two more places, corrected in `3f1dc31f`: where a resolution is written and where an integration begins, the last look first said what had moved and only then asked whose it was. With 5 new tests and 1 extended one, each of which fails on `7f2a14dc` |
| `1be47a20`, by the third session | Both findings of the eleventh review are closed, and rollback, its experiment and the merges stay approved. Changes needed, 1 high: which projects may wake their sessions was read once for a pass, so where the owner turned it off while one session was being served, the others were still woken | Corrected in `7b472245`: asked again for each session and right before each message leaves. The same question was missing in the requests to GitHub within a pass, for a rerun whose limit had been lowered, and for a check command that was running. With 4 new tests, each of which fails on `1be47a20`, and the reviewer's own probe through the real messenger: nobody else is woken |
| `d4605655`, all of it, by a fourth session, which has carried out real deployments of this application | Approved: deployment history and rollback within what it looked at, which fit how the application is really deployed, and the experiments with their conclusions within the documented limits. The correction after the twelfth review holds. Changes needed, 3 high and 1 medium: a rerun could still be asked for after the owner had forbidden it, if that happened while the repository was looked up, and so could the next page of a long answer. A session whose folder came to belong to another project in the middle of an operation finished it in the first. A check that passed in one project counted in another with the same files. It also showed that a running check wasn't ended while a pass was waiting for something else | Corrected in `6660af1a`. Every request to GitHub now leaves through one place that asks right before it. A look through all of this code for the same two causes found six more places: Git's answers were shared between projects although the trees they name are in one store only, so a second clone of a repository couldn't be looked at, and the same for a store that was made anew. What a session was told in one project wasn't told in its clone. A branch could be registered for another project's task. The hourly limit on integrations wasn't asked again where a start is written. A session that had moved to another project was woken every hour for what it can't read there. And a commit that is asked for by name was asked for again only after ten minutes if its jobs hadn't been read. With 10 new tests and 1 extended one |
| `eb954026`, by the fourth session, with main's #332 | Approved: the merge, and rollback and the experiments as before. All five findings of the thirteenth review are closed. Changes needed, 1 high: what a branch builds on was read before Git was asked what the commits contain, and the key of the result was made afterwards. A dependency that was declared in between was in the key and not in the order, so the integration passed without it, and was given again when somebody asked once more | Corrected in `d6a2d714`: Git is asked first, and the order, the dependencies, the checks and the key are then worked out together with the record, without a wait. A look had the same in small: the order it suggests went by what sessions had said when it began. With 5 new tests. Four change one input of a result after each answer of Git while a start is prepared: the result is always the one it would have had after the change, or none |
| `b7df71fa`, by the fourth session, with main's #331 | Approved: the merge, and rollback and the experiments as before. The finding of the fourteenth review is closed. Changes needed, 1 medium: right after the target became another branch at the same commit, or a finished branch was opened again without a new commit, asking for an integration gave the old result. It was shown as out of date, but the new one didn't start until somebody asked again after the next pass | Corrected in `35c4a89f`: the key has the target branch and whether each branch is reported finished, and an earlier result is given again only if it is shown as one that counts. What a look finds counts at once, and not at the next pass. The same cause was in three more places: the owner could approve a resolution for commits a branch had left, a session was told what an integration had said of such commits, and a start or a report could go by a look that had begun before the last commit. With 4 new tests, all of which fail on the reviewed code |
| `4c40881a`, by the fourth session, with main's #329 | Approved: the merge, and rollback and the experiments as before. The finding of the fifteenth review is closed. Changes needed, 1 medium: right after the owner chose another target nothing old was settled until a look had found it. In that time the approval of an outdated resolution was recorded and started an integration of other commits, and a session was told of an integration that no longer counted | Corrected in `6002f4b2`: an approval looks first, counts only for the two commits it was made for, and is refused while nobody can say where the branches are. The start that follows it holds to the same. Whether news still holds is asked wherever it is counted, handed over or sent, and it is kept back, not lost, while nobody can say. Found on the way: a session could be woken for such news, was told of a failed check of a commit its branch had left, and an approval could take in a third branch that had been opened again. With 6 new tests, all of which fail on the reviewed code |
| `f0cee5ec`, by the fourth session, with main's #330 | Approved: development coordination, the merge, and rollback and the experiments as before. The finding of the sixteenth review is closed, and there is no further one in the code. Changes needed, 1 medium in a test: it took the first of two integrations with the same time for the newer one, which is chance | The test looks for the one that is new, by its id. It had failed here in 4 of 8 repetitions, and passed 12 of 12 since. The other tests of that day passed 3 to 6 repetitions each |
| `868479d6`, by the fourth session | Approved: every part, and no finding is open | Looking at how the project coordinator's tables fit into a restoration showed four places where the rules themselves were wrong, on tables that main already has. The history of a project's trust brought back a trust that was given since the checkpoint, though none of its rules, so nobody could read by it. A run kept a leader who had been named since and wasn't there any more, and the session stayed held for it. A run's history, who had a part in it and its generations went back like a grant. And a new table whose name begins like others' passed the test without a decision. Each is corrected, with 2 new tests, 1 for the records that go with a grant on purpose, and 2 stricter ones. Nine protections were taken out one at a time, and each time a test failed |
| The corrected commit | On the pull request | |

- **Hosted CI at `f0cee5ec`,** the code of the seventeenth review with main at `832f9be0`: the source checks and all 8 parts of the tests passed at the first attempt. The run of the final commit is on the pull request. Before it, at `abe3ec29`, 1 of the 8 parts had failed: the C# compiler took more than the 10 s that a test of Grok's native process allows it, and this branch doesn't touch that.
- **Here, on the corrected code:** the acceptance rehearsal passed, and so did 136 tests of this branch's other parts, the tests of the deployment records, of the ledger's upgrade and of the working claims, both type checks and the format check. The tests that turn a setting off do it once at each moment of a pass, for each of four settings: no request that it forbids left afterwards. On the code of the twelfth review all 76 tests of deployments and restorations passed, 95 tests of the parts of working state that this branch meets, the web build and `npm run test:design`, which finds no added design debt. None of those parts has changed since. The 27 tests of Team's autonomy passed here on the code of the eleventh review, and hosted CI runs them again.
- **With main's #322** came leaders of one run and new tables. A leading role that reaches only a workstream or a run reached the whole project here. It doesn't any more (`5b977e63`). And each new table has its rule in a restoration, so that what the engine did without asking still counts afterwards (`bec7598f`). Each has a test that fails without it.
- **The experiments:** every part of `rollback.ts` ran again after the tenth review, on the code of `3fc4f919`. `real` and `loss` ran at `fd8cfdd1`, which has main's #328 and #326 in it and changes nothing in how a run is carried out. How it is carried out hasn't changed since, but which records it keeps has, so both ran again on that code. `loss` first failed: a session's place in a run and a project's generation are records that stay, and are now put right where the role or claim they speak of goes. The preview counts what is lost, and nothing is there. The experiment now accepts exactly these two forms and counts them, and any other change of a record that stays still fails it. The plan says in words that a run whose leader was named since then has none.
  After the eleventh review every part of `overlap.ts`, `integration.ts` and `ci.ts` but `ci real` ran again, since a notice is handed over in another way now, after the twelfth review `ci.ts` and three parts of `integration.ts` once more, after the thirteenth all of them again, after the fourteenth all of `integration.ts` and three parts of `overlap.ts`, after the fifteenth all of both, and after the sixteenth all three again. Beside another experiment every kill of `overlap.ts crash` came before the look had written anything, so it ran once more alone: then the kills fall on both sides of the write. No claim failed, and `ci whose` told the same 76 failures each time. The machine was busy with other work, so the stored results are still those of the quiet one. Under the same load the code before and after took the same time: a first look 10.5 s and 10.5 s, a look without news 0.24 s and 0.25 s. To ask again whom 360 findings of 120 sessions concern takes 0.1 s, with 350 branches.

## Experiments

`node experiments/development/<file>.ts [part]`. Each has a baseline, and its result is in `experiments/development/results/`. They use temporary repositories, ledgers and
installations. Two parts only read something real: `ci real` reads this repository's own failed runs, and `rollback real` clones it. The machine is the owner's, with 24 processor threads.

### Conflicts (`overlap.ts`)

The truth is worked out by a merge of its own in a normal checkout, not by the code under test.

| Question | Baseline | Result |
|---|---|---|
| 557 pairs of branches, 44 of them in conflict | Same file names: 126 false alarms, 3 missed | None missed, none made up. With the target: 12 of 12 |
| Pairs where the target moved on | Merging two branches as they are says "conflict" for 57 pairs that are fine once on the target | None of those |
| Uncommitted work, 27 conflicts in 66 pairs | Commits alone: 9 missed | None missed, and no byte of the checkouts changed |
| 100 branches of this repository's size | | First look 9 s, a look without news 0.15 s, one moved branch 0.5 s. The engine never paused more than 26 ms |
| Branches that get 586 commits during 6 looks | | No agent's Git command failed, and the next look is right |
| Killed at 11 moments of a first look | | The ledger is sound, and nobody is told twice |

### Integrations (`integration.ts`)

| Question | Baseline | Result |
|---|---|---|
| Is the combined tree right? 4 made-up histories of 12 branches | Merging by hand, with the 12 branches and what each is made on read from Git and not from the result | The same tree with the same branches left out, none forgotten, and none before one it is made on, 4 of 4 |
| Whose fault is a failure of the combination? 8 cases with 11 planted faults, 3 of a single branch, 4 of a pair and 4 of three | Each branch alone: 8 runs, 3 found and 8 missed. Alone and in every pair: 36 runs, 7 found and 4 missed | All 11 at the right door, in 8 to 24 runs |
| A branch or the target moves while an integration runs or after it, 16 times. Then the engine's pass or only another session's look sees it, and in half of them the engine starts again before its pass | Before the third review: 1 of 16 was shown as passed again after the start (`integration-stale-before.json`) | None. Before anybody has looked, the page can't know |
| Killed at 10 points | | An unfinished one says nothing of any commit. The next gives the undisturbed answer. No checkout is left behind |

### Checks (`ci.ts`)

GitHub is simulated, so the truth of each failure is known.

| Question | Baseline | Result |
|---|---|---|
| Whose is a failure? 50 real regressions among flaky tests, infrastructure faults and failures of the target | Telling every failure: 249 told for nothing. "The target passes, so it's yours": 82 told for nothing, 13 missed | 50 of 50 told, each once and by its own branch and check. 26 told for nothing, none of which passed in either of its two attempts: 19 with a flaky test, told as new, and 7 with a log that names nothing, told as "unknown" |
| A worker who never manages, and two failures that take turns | A word every round (24) | 3 words and one escalation for each check |
| An hour with 100 branches | 6,000 requests | 420 requests. GitHub allows 5,000 |
| Killed before and after each of 33 calls | | No run is asked for twice, and everybody is told exactly once |
| This repository's own 37 failed jobs | | The log says what failed in 36 |

**To read these fairly:** the truth of the first part was extended to cover both attempts of a run, and one expectation was reworded, after the first results were seen. An early version of the last-but-one part compared with a counter that
had moved on. Both were changed before the results above. In a repetition after the second review the first part's last claim failed: two failures that were told as "unknown" had a name by the end, and the count was of what they were called at the end.
It now counts what each notice said. Of the 19 with a flaky test, 8 failed of it twice, and in 11 the machine died the other time. An earlier version of this page said that all 19 failed of it twice, which was only true of 8. The attempts that are made again used to draw their chances in the order the requests came in, so runs differed. Now each branch has its own, and three runs in a row told the same 76 things.

### Deployment history (`deployments.ts`)

| Question | Baseline | Result |
|---|---|---|
| 132 moves of ten installations, with the command and behind its back | "Whoever deployed last did this too": 37 wrong names | The 100 moves an engine started on are on record in order, each with the right session or with nobody's name |
| Moves nobody can see | | 32 of them: a version that was replaced again before any engine started leaves no trace |
| 60 engines killed while they write their start down | | The history is sound, without gaps or repeats |
| Two commands at once, 12 times | | One acts, and the other says why it doesn't |
| Cost | | About 0.1 s at a start, 7 ms a minute |

### Rollback (`rollback.ts`)

| Question | Baseline | Result |
|---|---|---|
| Killed at each of 141 points of a deployment and a restoration, and of settling them. Then somebody starts the application | Copying files by hand: 2 of 10 interrupted restorations started on parts that don't belong together | None did. The lock refused 100 starts, 30 times a whole version was running already, and 11 starts got a whole one. After one `recover` each was exactly the former commit (114) or the approved one (27), with its ledger, settings and packages |
| Nothing is killed, and somebody else writes the ledger, `kept-records.db` or the settings file at one of the points from the stop to the opening of the gate, or while the owner is asked again: 99 cases. In 20 of them the command's own checkpoint has the write: 16 were done with it, and 4 were put back, because what was written into `kept-records.db` was no database. The other 79 came too late for the checkpoint | The code of the fourth review, 63 such cases: their write was lost in 8, and in 32 it was in the files that the gate was opened on for the approved version (`rollback-meanwhile-before.json`) | None of either. 67 were put back with theirs untouched, and 12 stopped and named the file |
| The same, and what they change is what the command goes back to, or what it prepared from that: 66 cases | The code of the fifth review, 52 cases: the change reached the live files in 4 (`rollback-inside-before.json`) | In none. 26 were put back. In 40 the file had been read for the last time, and the command ended as approved |
| The same, and what they change is the checkpoint that the command itself made, which is the way back: 72 cases, up to its last look at it | 60 cases. The code of the fifth review: all 60 ended as done, with no way back and not a word of it, 2 of them with the change in the live files and 4 after a try on it. The code of the sixth: 56 of 60 (`rollback-wayback-before.json`) | None. 56 were put back. 16 came after the gate was opened, and ended as failed because the checkpoint can't be used |
| Another program has a file open that the command wants to move (`held`), or acts while the command looks at everything for the last time, forward (`looks`) or on the way back (`returns`). It writes the ledger or a setting, changes what is prepared, damages the run's checkpoint, moves the checkout or edits a file of it. And a file of its own is beside the live ones: 103 cases, 95 of them before the gate was opened | The code of the seventh review, the 72 of these cases that it comes to, 50 of them before the opening: 2 writes lost, 17 times the gate was opened on something else than was tried or was there before, and in 58 the other program's own file was overwritten or used up (`rollback-held-before.json`, `rollback-looks-before.json`, `rollback-returns-before.json`) | None of any. 5 were done, 58 put back, 38 stopped and said why, and 2 ended as failed because of what was done after the opening |
| A restoration is put back, and that is cut short, begun again, cut short at the same point again where it comes to it, and settled (`again`). The setting that was there after the stop is another one, has the very bytes of the approved one, is missing, or is missing and made anew with those bytes in between: 68 cases | The code of the eighth review: in 9 the owner's setting was gone at the end, and 3 couldn't be settled any more (`rollback-again-before.json`) | All 68 were undone, with exactly the rows, the version, the setting and the other files that were there, and with what was made since |
| For a moment a file has two names, as it gets its place. Another program opens it by the one in the run's folder, for 0.4 s or until the command has ended, at 14 points there and back: 28 cases (`names`) | The code of the ninth review: the gate was opened on a file with two names in 14 cases, 2 of them on the way back, and in 8 the name was there at the end (`rollback-names-before.json`) | In none. That name could still be opened in 8 of the 28. 14 were done, 12 put back, and 2 stopped with the gate closed until the other program was gone |
| Somebody else gives the ledger or the setting that is in its place another name, at 17 moments of a deployment, a restoration and their way back, up to the middle of the last look: 36 cases (`linked`) | The code of the tenth review: the gate was opened on a file with two names in all 36 (`rollback-linked-before.json`) | In none, and that name stays. 10 were put back under their one name. 26 stopped, and so did the next command, `recover` or "leave it as it is", until that name was gone |
| Does the judge of these parts see a fault? The experiment plants one itself, right before the judge looks: 31 cases, and 4 with nothing planted (`controls`) | | It names each of the 31, and nothing in the 4. On a drive without hard links, which is made up here, the experiment says that it can't tell, and gives no result |
| Killed at 53 moments with a 45 MB ledger: 29 random ones, 12 fixed offsets after the gate was opened, and 12 after the step that moves the files began (`random` and `offsets`) | | The same: 41 refused, 10 running, 2 started on a whole one. All 29 random ones came before the gate was opened. Of the last 12, 9 came before any file had moved, and 3 after all had. Which files a kill finds half moved is chance: an earlier repetition had 1 of 12. The first of these runs had one fault, see below |
| A restoration killed at each of 29 points, and then somebody else writes the ledger or the settings file it is about: 58 cases | The code before the third review, 50 cases: their file was replaced in 4 cases, the version was started with it in place of the approved one in 5, and in 7 even moving it away didn't help (`rollback-foreign-before.json`) | None of these. 34 were put back with their file untouched, 12 refused by name and were put back once the file was moved away, and in 12 the gate was already open, so the version could have written the file itself |
| What a restoration loses, on a 121 MB ledger with 161 tables | A copy of `ledger.db` alone missed the last 100 records each time | The preview names exactly the rows an independent count finds. No used approval, revoked permission or sent message comes back |
| Main's real engine to this branch's, back, and to this branch's again | | Schema 51 to 52, back to 51 and to 52 again. A retry that was used under 52 was still used the third time, although 51 has no table for it. Down 7.0 s and 6.7 s, with the try of the stopped ledger, the comparisons and the reading of the new checkpoint that both make while the engine is down. Earlier runs took 4.0 to 6.3 s, and 7.5 s and 14.1 s while memory was short |

**To read these fairly:** the experiments found two faults in the correction itself, before this table was made. After a kill right behind the stop, `recover` took SQLite's index beside the ledger, which reading it writes anew, for somebody else at work, and never ended. And a prepared file that was changed in the very instant it got its place was left there behind the closed gate. Both have a test now.
Three measures of `held`, `looks` and `returns` were corrected after first results were seen. The approved version of a restoration is the former one. An act counts by whether it came before the gate was opened. And a deployment isn't judged by the settings file, which it doesn't touch: 3 cases had failed only by that. The baselines were made with the final measures. What these parts judge is recorded by the experiment at the moment of the try and of the opening, not taken from what the command says.
Until the eighth review the way back was judged only by its commit and its schema, so a lost setting would have passed. Now the experiment keeps its own copy of the ledger, the settings file and `kept-records.db` as they were after the stop, adds what it wrote since, and compares all of it when the gate is opened. That is so in all parts but `cuts`, `foreign`, `random` and `offsets`, which compare the version, the schema, the number of messages, a name, the setting and the packages. The baselines of `meanwhile` and `inside` are from before that.
Until the tenth review a part could pass with nothing to judge: where every restoration was undone at once, as on a drive that gives no file a second name, no gate was opened on anything wrong. Now an undisturbed deployment and restoration have to work first, and each part names what has to have come up in it. In the stored results from before that all of it had come up, by a count made afterwards. The baselines weren't made again.
The same computer ran other programs, and twice a part was cut off by its time limit. Those runs aren't counted.

**The fault the random kills found:** a killed command had started an engine that was still opening its ledger. The next command started a second one, saw that one end, and recorded a failure, although the first came up. It now waits for whichever engine has the
folder. `results/rollback-random-before.json` keeps that run. A repetition after the fourth review found another: the Git of the killed command was still at work or had just been ended, and the next command failed on its lock with Git's own words. It did no harm, and a later try would have settled it.
Now it waits for that Git, or for its lock to be at rest. One after the sixth review found a third, before anything was stopped: a command that read the ledger while the engine had it to itself for a moment ended with "database is locked". Now it waits up to 5 s. The baseline is a plain copy of files, not the way this application was really deployed until now.

## Limits

- **Git 2.45 or later** is needed. An older one is named, and nothing runs.
- Filters such as Git LFS and merge drivers of a project's own aren't run in trial merges. A checkout for an integration has LFS pointers in place of the files.
- The checks run with the owner's rights, as every session here does. Only the owner sets them.
- A flaky test can't be told from a regression by its log when no attempt passes: it failed twice, or the machine died the other time. It is told as new.
- Between two looks (every 20 seconds while a project is on) a result can be of commits that have just moved. Whatever acts on one looks first.
- A failed check is judged as new or as the target's own when it fails, against the target of that time. Choosing another target doesn't judge it again: its next run does. While Settings name a branch that isn't there, sessions are told nothing, and `status` says why.
- A plan for an upgrade says what is removed or rewritten by comparing rows. A table that an upgrade gives another name counts as gone, with its rows.
- After a restoration to a version without development coordination, its settings are given again. What it used up isn't forgotten.
- The page works a plan out and gives the command. It doesn't start it: whatever replaces the engine can't be the engine's own child.
- After an escalation nobody is told of that check of that branch again, also when it passes for a while and fails anew. The page and the tool's `status` still show it.
- A version from before 5 December 2026 doesn't know the lock, so nothing goes back to one.
- After the stop, other programs than engines can still write. No file of the owner's is written over: what is there is moved to the run's folder and looked at after that, and the gate is opened only on files that nobody has touched since the last look. What remains is the moment of that check, about 0.1 s for this repository's 1,472 files and next to nothing for the ledger, which comes last, and a write that leaves the file's time as it was. Packages that were prepared or put aside aren't compared.
- That needs a drive on which a file can have a second name (NTFS). On another a restoration with data is refused before anything is moved. The replaced files stay in the run's folder beside its checkpoint, and nothing removes them.
- A restoration that is cut short before the gate is open is undone, and needs a new approval. What happens after the opening can only be found and said. If the version from before doesn't start again, the run is on record as undone with failed checks, and the page and the command say so.
- "Leave it as it is" can't be said while another program keeps writing the ledger or the version's files. It has to be ended first.
- The checkpoint that a command makes is the way back, and it is read again in full right before the gate is opened. If it is damaged after that, the command can only say so: it ends as failed, although the version runs. Nobody reads it again later, until a plan to go back is made.
- A restoration with data takes tasks, messages and memory made since the checkpoint away. The preview counts them, and the ledger as it was is kept in a checkpoint of its own.
- Team is paused after a restoration with data, and what runs were allowed without asking ends.
- A run that had ended, and that goes to a version from before ledger 51 and back, is marked as ended where the upgrade finds it, as any run from before 51 is ([Team's report](team-report.md)).
- Checkpoints are on the same disk. They protect from a bad version, not from a dead disk. None is ever deleted by itself.
- The engine's Git store isn't pruned. After the experiments' 100 branches it had 4 MB.
- What is settled is removed after 90 days: closed overlaps, checks, notices that were read, and integrations.
