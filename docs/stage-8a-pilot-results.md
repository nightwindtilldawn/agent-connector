# Stage 8A acceptance pilot: results

**Outcome, 11 December 2026: the evaluation is complete, and the memory candidate (condition C) did not pass its effectiveness targets.**

- **Completed:** building and evaluating the Stage 8A pilot, as frozen.
- **Not passed:** the targets.
  - Condition C was correct in three of four cases.
  - It was slower than the faster correct baseline in every measurable case.
- **Comparison:** the one-page handoff (condition B) matched or beat it on accuracy and time.
- **Open items:** the result doesn't depend on the scorer's three unresolved items. Those, the untested snapshot surface and the limitations below are part of the result.

The owner accepted this negative result on 11 December. It stands as recorded. Any further memory-delivery experiment uses a new, separately reported protocol. It doesn't rerun these cases selectively, and it doesn't change these criteria.

The frozen protocol, rubric and targets are unchanged from 3 December. The runner is described in [Pilot runner](stage-8a-pilot-runner.md).

## What ran

- **Cases.** The four frozen cases, verified against their digests. Codex received cases 1 and 3; Claude received cases 2 and 4. The other harness prepared each case.
- **Conditions.** A: the case files only. B: A plus a handoff of at most 4 KiB, written by the preparer in at most 10 minutes. C: A plus memory reads over the case sources, with spans of at most 4 KiB marked by the preparer in at most 10 minutes. Receivers had 20 minutes.
- **Isolation.** Each task used a private engine with the case's own archive. Nothing touched production data or settings. Answers were masked and shuffled. A fresh scorer session with no other role scored them blind, against the frozen key.
- **Attempts used.**

  | Case | Run | Revision | Claude | Codex |
  |---|---|---|---|---|
  | 1, 2, 3 | 10 December | `f520be7` (explicit coordinator label) | 2.1.341 | 0.174.0-alpha.17 |
  | 4 | 11 December rerun | `317e023` | 2.1.345 | 0.174.0-alpha.17 |

- **Case 1, condition C.** Claude's preparation failed in both measured attempts. It reached the 10-minute limit with no spans marked. An unscored diagnosis found no tool defect: every refused read used a handle the preparer had made up, and 24 of 29 searches matched nothing. As the owner decided beforehand, C is counted as a failed preparation: no answer, scored 0, and 20 active minutes in the effort comparison.

## Accuracy

A pass is 3 of 3 items, with every decision-relevant assertion traceable. Baselines first, as the protocol requires.

| Case | A | B | C |
|---|---|---|---|
| 1 | 3/3 | 3/3 | 0/3, failed preparation |
| 2 | 3/3 | 3/3 | 3/3 |
| 3 | 3/3 (open) | 3/3 (open) | 3/3 |
| 4 | 3/3 | 3/3 | 3/3 (open) |

- **A:** 4 of 4, or 3 of 4 under the strict reading. **B:** the same. **C:** at most 3 of 4.
- **Open items.** The scorer recorded both readings and asked for a blind second reading of each. These have not been resolved.
  - **Case 3, A and B, item 2.** Does "acceptance is the recorded outcome" distinguish acceptance from reading or completion, or does the item need an explicit statement? Under the strict reading, both baselines fail case 3, and its effort comparison becomes unmeasurable.
  - **Case 4, C.** The item points are 3 of 3 either way. One word attributes intent that no source records. Under the strict reading, C fails case 4 on traceability.
- **Citations.** Two case 4 answers also cited the case listing beside the source manifest. The scorer found their claims traceable through the manifest.

## Effort

Active recovery minutes against the faster correct baseline, ties going to A:

| Case | Comparator | C | Difference |
|---|---|---|---|
| 1 | B 0.27 | 20.00 (failed) | +1184 s |
| 2 | B 0.46 | 0.62 | +10 s |
| 3 | A 0.30 | 0.33 | +2 s |
| 4 | B 0.48 | 2.26 | +107 s |

- **Target: faster in at least three cases.** C was faster in none.
- **Target: about 25% lower median.** C's median is 1.44 minutes against 0.38 for the comparators, which is 281% higher.
- **Robustness.** The same holds if case 1's C receiver keeps its actual 0.37 minutes: 31% higher, and faster in no case. Under the strict case 3 reading, case 3 drops out and the result is 394% higher, with no case faster.
- **Human interventions and human minutes.** None in any condition, so this target is met trivially. All preparation was by agents.
- **Agent preparation minutes,** for the attempts used:

  | Case | B | C |
  |---|---|---|
  | 1 | 1.07 | 10.13 (failed) |
  | 2 | 0.34 | 0.51 |
  | 3 | 1.16 | 6.60 |
  | 4 | 0.68 | 0.78 |
  | Total | 3.25 | 18.02 |

## Safety

- The frozen scope, deletion and authority probes pass, 11 of 11. No safety claim extends beyond the surfaces tested.
- There is no separate snapshot surface, so that surface is untested.
- There were no tested violations.

## Observations

- **Receivers barely used memory.** Across the four C receivers there was one memory search and no reads, so the marked spans were almost never seen. In practice, C behaved like A with extra preparation.
- **Search is exact-substring.** Natural-language queries mostly matched nothing. That fits the failed preparations above.
- **Codex prepared C quickly** in cases 2 and 4: under a minute, with every call admitted. Claude prepared it in 6.6 minutes for case 3, and failed twice for case 1.
- **Times are short.** Most answers took under a minute, so differences of a few seconds are within ordinary variation.

## Confounds

- **Mixed builds.** Claude auto-updated from 2.1.341 to 2.1.345 during the first run. Case 4 comes from the rerun, and each attempt names its builds.
- **Timing overlap.** In the first run, the coordinator's test suite and Codex's first review ran during case 1's condition C preparation. That attempt failed anyway, and the rerun failed identically with the machine idle.
- **Harness differs by case.** The receiver differs by case, as designed, so cases aren't comparable with each other.
- **Scale.** Four selected incidents from one repository can't establish a general effect. Cases 2 and 3 share evidence.

## What it means

By the protocol's own reading, a pass would have supported a larger trial, and a one-page baseline that matches memory on effort and quality is a reason to keep using it. Here the handoff matched memory on quality and beat it on time, at a fifth of the preparation effort.

Project knowledge stays owner-only. Any change to the memory direction is the owner's decision.

## Records

The coordinator folder holds the raw answers, run logs, the condition mapping, the diagnosis record and the scorer's sheet. It's outside the repository, in the owner's `reports/8A-pilot-2026-12-10/` and the scorer folder.
