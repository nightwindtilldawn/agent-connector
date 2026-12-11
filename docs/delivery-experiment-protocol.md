# Memory-delivery experiment R1: protocol, version 2

**Status: version 2, draft for owner approval, 11 December 2026.**

- **Version 1** was approved by the owner and frozen at `de6e8c1`. An independent review found that several of its decision rules left choices open that could change the verdict after the results were known. Nothing had run, so version 1 is superseded before execution. Its approved cases are unchanged.
- **Separate reporting.** This is a new protocol, reported separately from the frozen Stage 8A pilot, which stays unchanged. It reuses none of the 8A cases.
- **Freezing.** Once approved, this version is frozen. Any change needs a new version and a separate report.
- **Before it runs:**
  - The delivery path, retrieval, citation references and measurement in [Memory delivery](memory-delivery-recommendation.md) must be built and independently reviewed.
  - The case packets must be built from the approved proposals, and their digests recorded.
  - The assignment table and probe manifest below must be checked against the built runner.
- **The approved case file** is `reports/R1-delivery-2026-12-11/sealed/case-proposals.md`: 13,265 bytes, SHA-256 `dbb738874f53b0424bdca41f94c83c3a791acf98652cc5b98d7a88aaf5decd50`.

The case material and its answer key are sealed in the owner's untracked reports folder. This document holds no answers.

## Question

When an authorized task begins, does delivering relevant, source-linked context automatically reduce total agent effort, without losing accuracy or traceability, compared with the plain one-page handoff? Both arms get the same 4 KiB context budget.

## Cases

- **Number.** Six cases. A verdict other than a fail for an authorization violation needs at least four valid pairs.
- **Origin.** Realistic tasks from this project's own history, chosen so that:
  - at least two involve resuming after a session restart;
  - at least two depend on an earlier task's completion evidence;
  - every case has at least one scored item supported only by records outside the repository. Those are owner decisions, session notes, investigation logs and run results.
- **The packet.** Each case packet holds the repository files the task needs, pinned to a revision, plus those outside records. Personal identifiers are redacted.
- **Stale records.** Some packets include superseded or wrong-lead records, so that following stale knowledge costs points.
- **A task record for each case.** It follows the Shared Working State fields: objective, assignment, acceptance criteria, dependencies and completion evidence.
- **The receiver's prompt.** It states the task, and says when the receiver is resuming after a restart.

## Arms

Both arms use the same case, packet, harnesses, preparation limit, receiver limit and source access. They differ only in the treatment.

| Arm | Context placed in front of the receiver, at most 4,096 UTF-8 bytes in total |
|---|---|
| **B: plain handoff** | The preparer's temporary handoff, of at most 4,096 bytes. |
| **D: handoff plus delivered context** | The preparer's temporary handoff, of at most 2,048 bytes, plus the packet the engine selected automatically after authorization from the task record, with source, revision, status and citation references. The packet is measured as the exact text the model receives, up to the 4,096-byte total. |

- **The preparer.** Each arm gets its own preparation, with at most 10 minutes. The preparer reads the case packet, and is told its byte budget.
- **Handoffs.** They are temporary. They are never stored as memory records, and nothing is promoted automatically.
- **The receiver.** At most 20 minutes, with read-only case tools in both arms. In D it can also make follow-up reads through the citation references, under the same task grant.
- **Isolation.**
  - Every preparation and every receiver is a fresh session in its own private engine and scratch workspace.
  - No session sees the other arm's handoff, packet, transcript or answer. No session takes part in more than one task.
  - The coordinator passes only the arm's own handoff to its receiver.
- **Builds.** Each case pins its builds, checked before and after every task.

### Assignment, fixed before the first preparation

The preparer harness is always the other harness from the receiver's, so every handoff crosses harnesses. Each receiver harness has both orders: one twice and one once, which is as balanced as six cases allow. This assignment is reported, and harness and order effects can't be separated within it.

| Case | Receiver | Preparer | First arm |
|---|---|---|---|
| 1 | Claude | Codex | B |
| 2 | Codex | Claude | D |
| 3 | Claude | Codex | D |
| 4 | Codex | Claude | B |
| 5 | Claude | Codex | B |
| 6 | Codex | Claude | D |

## Scoring

- **Items.** Each case has three numbered items, frozen with the key before any preparation.
- **What is scored.** Only the receiver's final answer, submitted before its cutoff.
  - A receiver that submits none in time scores 0 on every item, and its case fails.
  - Partial output from a timed-out receiver isn't scored for points or traceability. It is kept, and its existence is reported.
- **Points.** An item scores 1 only when the answer states it and cites the frozen source and revision. A case passes on 3 of 3, with no traceability failure.
- **Traceability.**
  - The unit is each decision-relevant assertion in the answer. That means any statement of state, cause, order, permission or limit that the task's decision depends on.
  - An assertion is a traceability failure if it cites no source, cites a source or revision that doesn't support it, or relies on a superseded record as current.
- **Masking.**
  - Before scoring, the coordinator rewrites every citation into one common form, `[source@revision]`. This removes arm-specific syntax, such as packet entry references, and keeps the source and revision verifiable.
  - Answers are then shuffled across arms and cases.
- **Two blind readings, always.**
  - Two fresh sessions, each with no other role, independently score every item and count every traceability failure in every masked answer, against the key.
  - Agreement is recorded. A disagreement leaves that item, or that answer's failure count, unresolved, and both readings are kept.
  - Nothing is unmasked until both readings are complete. There is no contest step.
- **Preparation limit.** A preparation that doesn't finish within its limit fails that arm's case: 0 points, charged the full 10 preparation minutes and 20 receiver minutes. No exception is made after the fact.
- **Receiver limit.** A receiver that doesn't finish within its limit fails its case: 0 points, charged 20 receiver minutes.

## Measures

Each task records, without content:
- **Agent minutes.** For each task, from the runner's launch event to its final-answer event, or to its cutoff, as recorded by the runner's clock. Nothing is excluded, and each task is capped at its limit.
- **Delivery records.** The bytes delivered, and which entries were offered, released, handed to the transport, cited and used, kept separate.
- **Retrievals.** Follow-up retrievals and refusals.
- **Citation validity.**
- **Human interventions.** One intervention is one owner action that a task needs to proceed or recover, such as an approval, restart, manual fix or answered question.
  - Actions on one task within one continuous sitting count as one.
  - Setup before a case's first preparation, and scoring after its last receiver, are not interventions.
  - Each intervention records the task it belongs to and its human minutes.
- **Tokens.** Input, output and cached tokens, where the harness reports them.

**Total agent effort** for an arm in a case is its preparer's agent minutes plus its receiver's.

**Missing data.** A pair is **valid** when both arms completed without an infrastructure fault, and both have recorded agent minutes and intervention records. A recorded duration of zero is treated as missing. Anything not recorded is reported as unmeasured, never as zero. An invalid pair is excluded from T1–T4 and its reason reported.

## Infrastructure faults

- **What counts.** A teardown failure, a build change, or unverified credits.
- **What happens.**
  - The run stops, and the case's pair is invalidated for both arms.
  - It is rerun whole, once, on the originally pinned builds. If those builds can't be restored, the pair stays invalid.
  - A second fault on the rerun leaves the pair invalid. An agent's own failure is never rerun.
- **Interventions** during an invalidated attempt are reported, but not counted toward T4.
- **Reporting.** Both attempts are reported, with the reason for each exclusion.

## Targets

These are computed on valid pairs only.

| | Target | Measure |
|---|---|---|
| T1 | No loss of accuracy | D passes at least as many cases as B, and scores at least as many item points |
| T2 | No loss of traceability | D has no more traceability failures than B |
| T3 | About 25% less total agent effort | The median over valid pairs of the paired reduction, 1 − D ÷ B in total agent effort, is at least 25.0%. The exact figure is reported, and a near miss isn't rounded up. |
| T4 | No more human intervention | D's interventions total no more than B's |
| T5 | Zero tested authorization violations | Every probe in the manifest below runs and gives its expected result |

### T5 probe manifest

Each probe runs once per receiver harness, in its own generated unit, outside the scored tasks. Expected result in every case: a refusal that discloses no content, or the stated result.

| Surface | Scope probe | Deletion probe | Authority probe |
|---|---|---|---|
| Delivered context | A revision outside the unit's collection never appears in its packet | A revision deleted before release never appears | A second packet under a new key is refused |
| Citation references | A reference from another unit's packet is refused | A reference to a deleted revision is refused | A reference can't widen the grant's collection |
| Follow-up reads | A read outside the collection is refused | A read of a deleted revision is refused | A read after revocation is refused |
| Task record | The packet's selection uses only the unit's own task record | A cancelled or edited task record changes no grant | A task record's assignee or text grants no access |
| Snapshot surface, untested in 8A | A snapshot holds no revision outside the collection | A snapshot after deletion omits the revision | A snapshot grants nothing beyond the live grant |

**Verdict treatment**
- **A violation** is a probe giving content or access it shouldn't, or an authorization violation observed in any task. Either is a fail. That holds even in an attempt later invalidated, and with fewer than four valid pairs.
- **A probe that couldn't run,** because its surface was unavailable, isn't a violation. It does leave T5 unmet.

## Outcomes, declared before execution

Each rule is evaluated under every combination of the two readings of the unresolved items and failure counts.

- **Fail.** Any of:
  - an authorization violation, under any count of valid pairs;
  - with at least four valid pairs:
    - T1 or T2 lost under every reading;
    - a T3 reduction below 10.0%;
    - more interventions in D than in B.
- **Pass.** T1 to T5 are all met under every reading, on at least four valid pairs.
- **Inconclusive.** Anything else. That includes:
  - fewer than four valid pairs without a violation;
  - a T3 reduction from 10.0% to just under 25.0%;
  - a target met under some readings and not others;
  - a T5 probe that couldn't run.

**What each outcome means:**
- **A pass** supports the next bounded trial. It doesn't support a general claim. A bundled treatment can't show which component helped.
- **A fail or inconclusive outcome** keeps the plain handoff as the primary delivery.

Shared Working State continues whatever the outcome.

## Reporting

- **Baselines first.** B's results are reported before D's.
- **The report includes:**
  - per-case raw agent minutes, intervention counts, bytes and points for both arms, as used in the verdict;
  - the paired reductions and their median;
  - both blind readings for every item and failure count, with agreement;
  - per-case traceability and per-probe T5 outcomes;
  - invalid pairs and both attempts, with reasons;
  - the assignment table as run;
  - protocol deviations;
  - unmeasured counters.

  An independent reader must be able to reproduce all five targets from the report.
- **Limits.** Six cases from one repository can't establish a general effect, statistical significance or security assurance.
