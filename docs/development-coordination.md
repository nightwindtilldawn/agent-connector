# Development coordination

**Status: in development on `claude/devops-coordination`, off by default. Not merged, not deployed.** The decisions and their
reasons are in [ADR 0010](adr/0010-development-coordination.md).

## What it does

| Mode of a project | What happens |
|---|---|
| **Off** (the default) | Nothing. A pass is one read of the settings |
| **Observe** | Agent Connector looks at the project's branches and checks, and shows the owner what it found. No agent hears of it |
| **Coordinate** | The same, and the sessions concerned and the leader are told. They can register branches and start integrations |

- **Conflicts.** Every 20 seconds it reads the project's branches and worktrees, uncommitted work included, and asks Git whether each pair can be merged on the
  current target. Overlaps that Git merges are shown and interrupt nobody. A conflict is told once to each of the two sessions and to the leader, with the paths, the reason and the order to go in.
- **Integrations.** Finished branches are combined with the target in a checkout of the engine's own, in an order that keeps dependencies, and the owner's checks run on the result. If a check fails, the branches at fault
  are found by trying smaller combinations. The result names the exact commits and tree, and is outdated as soon as one of them moves.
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

## Checklist

**Not started**, **in progress**, **built** (its tests pass here), **reviewed** (an independent reviewer approved it).

| Feature | Code | Status |
|---|---|---|
| Conflict detection | `src/development/git.ts`, `branches.ts` | built. First review's findings corrected, second review next |
| Integration manager | `src/development/integration.ts` | the same |
| CI monitoring | `src/development/ci.ts`, `ci-rules.ts`, `ci-github.ts` | the same |
| Deployment history | `src/deployment/history.ts`, `engine.ts` | built, review next |
| Rollback | `src/deployment/checkpoint.ts`, `plan.ts`, `carry.ts`, `reconcile.ts`, `gate.ts`, `run.ts` | built, review next |
| Engine, agent tool, routes | `src/development/development.ts`, `tool.ts`, `api.ts`, `src/deployment/page.ts` | built, review next |
| Page | `web/src/Development*.tsx` | not started |
| Acceptance rehearsal | `test/development-rehearsal.test.ts` | not started |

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
| Is the combined tree right? | Merging by hand | The same tree with the same branches left out, 4 of 4 histories |
| Whose fault is a failure of the combination? 8 cases with 11 planted faults | Each branch alone: 3 missed. Every pair: 36 runs | All at the right door in 8 to 24 runs |
| Branches move while it runs, and after | | No result counts for a commit its branch has left |
| Killed at 10 points | | An unfinished one says nothing of any commit. The next gives the undisturbed answer. No checkout is left behind |

### Checks (`ci.ts`)

GitHub is simulated, so the truth of each failure is known.

| Question | Baseline | Result |
|---|---|---|
| Whose is a failure? 50 real regressions among flaky tests, infrastructure faults and failures of the target | Telling every failure: 249 told for nothing. "The target passes, so it's yours": 82 told for nothing, 13 missed | 50 of 50 told. 24 told for nothing: 17 flaky tests that failed twice in a row, and 7 logs that name nothing, told as "unknown" |
| A worker who never manages, and two failures that take turns | A word every round (24) | 3 words and one escalation for each check |
| An hour with 100 branches | 6,000 requests | 420 requests. GitHub allows 5,000 |
| Killed before and after each of 33 calls | | No run is asked for twice, and everybody is told exactly once |
| This repository's own 37 failed jobs | | The log says what failed in 36 |

**To read these fairly:** the truth of the first part was extended to cover both attempts of a run, and one expectation was reworded, after the first results were seen. An early version of the last-but-one part compared with a counter that
had moved on. Both were changed before the results above.

### Deployment history (`deployments.ts`)

| Question | Baseline | Result |
|---|---|---|
| 132 moves of ten installations, with the command and behind its back | "Whoever deployed last did this too": 37 wrong names | The 100 moves an engine started on are on record in order, each with the right session or with nobody's name |
| Moves nobody can see | | 32 of them: a version that was replaced again before any engine started leaves no trace |
| 60 engines killed while they write their start down | | The history is sound, without gaps or repeats |
| Two commands at once, 12 times | | One acts, and the other says why it doesn't |
| Cost | | 85 ms at a start, 7 ms a minute |

### Rollback (`rollback.ts`)

| Question | Baseline | Result |
|---|---|---|
| Killed at each of 116 points of a deployment and a restoration | Copying files by hand: 2 of 10 interrupted restorations started on parts that don't belong together | None. Each was as before or as approved after one `recover` |
| Killed at 42 random moments, with a 45 MB ledger | | 39 were cut short, and the same holds. The first of these runs had one fault, see below |
| What a restoration loses, on a 121 MB ledger with 153 tables | A copy of `ledger.db` alone missed the last 100 records each time | The preview names exactly the rows an independent count finds. No used approval, revoked permission or sent message comes back |
| Main's real engine to this branch's and back | | Schema 50 to 52 and back to 50. Down 3.1 s and 2.5 s |

**The fault the random kills found:** a killed command had started an engine that was still opening its ledger. The next command started a second one, saw that one end, and recorded a failure, although the first came up. It now waits for whichever engine has the
folder. `results/rollback-random-before.json` keeps that run. The baseline is a plain copy of files, not the way this application was really deployed until now.

## Limits

- **Git 2.45 or later** is needed. An older one is named, and nothing runs.
- Filters such as Git LFS and merge drivers of a project's own aren't run in trial merges. A checkout for an integration has LFS pointers in place of the files.
- The checks run with the owner's rights, as every session here does. Only the owner sets them.
- A flaky test that fails twice in a row can't be told from a regression by its log. It is told as new, with both attempts.
- After an escalation nobody is told of that check of that branch again, also when it passes for a while and fails anew. The page and the tool's `status` still show it.
- A version from before 5 December 2026 doesn't know the lock, so nothing goes back to one.
- A restoration with data takes tasks, messages and memory made since the checkpoint away. The preview counts them, and the ledger as it was is kept in a checkpoint of its own.
- Team is paused after a restoration with data.
- Checkpoints are on the same disk. They protect from a bad version, not from a dead disk. None is ever deleted by itself.
- The engine's Git store isn't pruned. After the experiments' 100 branches it had 4 MB.
- What is settled is removed after 90 days: closed overlaps, checks, notices that were read, and integrations.
