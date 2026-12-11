# Stage 8A acceptance pilot: results

**Outcome, 11 December 2026: the evaluation is complete, and the memory candidate (condition C) did not pass its effectiveness targets.**

- **Completed:** building and evaluating the Stage 8A pilot, as frozen.
- **Not passed:** the targets. Condition C didn't reach four of four correct under any reading.
  - On the scorer's recorded readings, C passed three of four cases. With the unresolved items it passed two or three.
  - C was slower than the faster correct baseline in every measurable case.
- **Comparison:** the one-page handoff (condition B) was at least as accurate in aggregate, and was faster.
  - Recorded readings: A and B passed four of four cases each, against three for C.
  - With the unresolved items: A and B passed three or four each.
  - Under the strict case 3 reading, C would gain one case where no baseline passed.
- **Open items:** none of the scorer's three unresolved items changes the overall result. Those items, the untested snapshot surface, the protocol exceptions for case 1 and the limitations below are all part of the result.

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

- **Case 1, condition C: protocol exceptions.**
  - **The failures.** Claude's preparation reached the 10-minute limit with no spans marked, in both measured attempts. The first attempt's C receiver still answered, in 0.37 minutes, without marked spans. The rerun stopped the case before its receivers.
  - **The owner's decision.** On 11 December, after both measured failures and before the diagnosis and blind scoring, the owner decided what would follow if the diagnosis found the preparer's behaviour rather than a tool defect: count case 1's condition C as a failed preparation.
  - **The diagnosis.** One unscored run found no tool defect. Every refused read used a handle the preparer had made up, and 24 of 29 searches matched nothing.
  - **The result.** Under the owner's decision, the first attempt's completed C answer was replaced with no answer and scored 0. The frozen gate would otherwise have left case 1 without a valid attempt.
  - **A later adjudication.** The frozen protocol sets 20 active minutes for a receiver timeout. Applying it to this failed preparation, whose receiver actually finished in 0.37 minutes, was the coordinator's adjudication in this report. Both readings are reported below.

## Accuracy

A pass is 3 of 3 items, with every decision-relevant assertion traceable. Baselines first, as the protocol requires.

| Case | A | B | C |
|---|---|---|---|
| 1 | 3/3 | 3/3 | 0/3, failed preparation |
| 2 | 3/3 | 3/3 | 3/3 |
| 3 | 3/3 (open) | 3/3 (open) | 3/3 |
| 4 | 3/3 | 3/3 | 3/3 (open) |

Item points and case passes are different things: a case passes only on 3 of 3 points with every decision-relevant assertion traceable.

| Cases passed | A | B | C |
|---|---|---|---|
| Recorded readings | 4 of 4 | 4 of 4 | 3 of 4 |
| With the open items | 3 or 4 | 3 or 4 | 2 or 3 |

- **The target.** "Four of four correct candidate outcomes" fails under every reading.
- **The baselines.** On the recorded readings, B was more accurate than C. Under the strict case 3 reading, neither baseline passes case 3 and C does. That would be a case-level accuracy gain for C, where the effort comparison can't be made.
- **Open items.** The scorer recorded both readings and asked for a blind second reading of each. These have not been resolved.
  - **Case 3, A and B, item 2.** Does "acceptance is the recorded outcome" distinguish acceptance from reading or completion, or does the item need an explicit statement? Under the strict reading, both baselines fail case 3, and its effort comparison becomes unmeasurable.
  - **Case 4, C.** The item points are 3 of 3 either way. One word attributes intent that no source records. Under the strict reading, C fails case 4 on traceability despite its 3 of 3 points.
- **Citations.** Two case 4 answers also cited the case listing beside the source manifest. The scorer found their claims traceable through the manifest.

## Effort

**Raw active recovery minutes, all conditions** (receivers), with the agent preparation each condition needed:

| Case | A | B | C | B preparation | C preparation |
|---|---|---|---|---|---|
| 1 | 0.27 | 0.27 | 0.37, scored as a failed preparation | 1.07 | 10.13, failed |
| 2 | 0.54 | 0.46 | 0.62 | 0.34 | 0.51 |
| 3 | 0.30 | 0.31 | 0.33 | 1.16 | 6.60 |
| 4 | 1.52 | 0.48 | 2.26 | 0.68 | 0.78 |

**Recovery against the faster correct baseline,** with ties going to A. On the recorded readings the comparators are B, B, A and B, with no ties.

| Case | Comparator | C | Difference |
|---|---|---|---|
| 1 | B 0.27 | 20.00 under the timeout rule, 0.37 actual | +1184 s, or +6 s |
| 2 | B 0.46 | 0.62 | +10 s |
| 3 | A 0.30 | 0.33 | +2 s |
| 4 | B 0.48 | 2.26 | +107 s |

- **Target: faster in at least three cases.** C was faster in none, under every reading.
- **Target: about 25% lower median.**

  | Reading | C median | Comparator median | Difference |
  |---|---|---|---|
  | 20-minute rule for case 1 | 1.44 min | 0.38 min | +281.5% |
  | Case 1's actual 0.37 min | — | — | +30.6% |
  | Strict case 3 reading | — | — | +394.0% |

  The strict case 3 reading compares only three pairs, so no four-case efficiency claim can be made under it.
- **Total effort.** Recovery plus agent preparation against the same paired comparators, before any maintenance: 3.59 resource-minutes for the comparators, against 41.22 for C under the 20-minute rule, or 21.59 with case 1's actual receiver time.
- **Human interventions.** None observed in any task. The runner is autonomous.
- **Human minutes.** None observed in any task. The owner's approvals and adjudications sat outside the tasks and were not timed.
- **Not measured:** maintenance (each handoff was used once), waiting, duplicate investigations and stale-decision errors. The runner had no counters for them, so they are not reported as zero.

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

By the protocol's own reading, a pass would have supported a larger trial, and a one-page baseline that matches memory on effort and quality is a reason to keep using it. Here the handoff was at least as accurate in aggregate, faster, and far cheaper in total effort.

Project knowledge stays owner-only. Any change to the memory direction is the owner's decision.

## Records

The coordinator folder holds the raw answers, run logs, the condition mapping, the diagnosis record and the scorer's sheet. It's outside the repository, in the owner's `reports/8A-pilot-2026-12-10/` and the scorer folder.
