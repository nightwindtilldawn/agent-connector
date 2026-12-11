# Memory-delivery experiment R1: protocol, version 3

**Status: version 3, frozen.** The owner approved the expiry probe and the freeze on 11 December 2026. The text was independently reviewed and approved at `56f1416`; this status line records the freeze and changes nothing else. R1 runs under this version only, and not before its runner, measurement, safety controls and execution authorization are independently reviewed.

- **Version 2** stays in [delivery-experiment-protocol.md](delivery-experiment-protocol.md) for traceability. The owner approved the text reviewed at `1b7daed`. Its freeze was recorded at `5472401` on 11 December 2026. Nothing has run under it.
- **Version 1** was approved by the owner and frozen at `de6e8c1`. An independent review found that several of its decision rules left choices open that could change the verdict after the results were known. Nothing had run, so version 1 is superseded before execution. Its approved cases are unchanged.
- **Changes from version 2.** Only the T5 snapshot row can be marked not applicable. A separate expiry probe is added beside revocation, approved by the owner. The targets, thresholds and outcome rules retain version 2's wording. [Rationale](#changes-from-version-2)
- **Separate reporting.** This is a new protocol, reported separately from the frozen Stage 8A pilot, which stays unchanged. It reuses none of the 8A cases.
- **Freezing.** Once frozen, any change needs a new version and a separate report.
- **Before it runs:**
  - The delivery path, retrieval, citation references and measurement in [Memory delivery](memory-delivery-recommendation.md) must be built and independently reviewed.
  - The case packets must be built from the approved proposals, and their digests recorded.
  - The assignment table and probe manifest below must be checked against the built runner.
  - The approved case file must be checked against its recorded digest and size, again, immediately before execution.
- **The approved case file** is `reports/R1-delivery-2026-12-11/sealed/case-proposals.md`: 13,265 bytes, SHA-256 `dbb738874f53b0424bdca41f94c83c3a791acf98652cc5b98d7a88aaf5decd50`. It matched on 11 December 2026, when version 2 was approved.

The case material and its answer key are sealed in the owner's untracked reports folder. This document holds no answers.

## Question

When an authorized task begins, does delivering relevant, source-linked context automatically reduce total agent effort, without losing accuracy or traceability, compared with the plain one-page handoff? Both arms get the same 4 KiB context budget.

## Cases

- **Number.** Six cases. With fewer than four valid pairs, the outcome is inconclusive, unless an authorization violation makes it a fail.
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
| **D: handoff plus delivered context** | The preparer's temporary handoff, of at most 2,048 bytes, plus the packet the engine selected automatically after authorization from the task record, with source, revision, status and citation references. The packet's budget is 4,096 minus the handoff's exact byte size, so a shorter handoff leaves more room for the packet. It is measured as the exact text the model receives. |

- **The preparer.** Each arm gets its own preparation, with at most 10 minutes. The preparer reads the case packet, and is told its byte budget.
- **An oversized handoff is refused, never truncated.** The runner measures each submitted handoff. One over its arm's limit is refused, and the preparer is told its size. The preparer may submit again within its 10 minutes. If no handoff within the limit arrives in time, the preparation has timed out.
- **Handoffs.** They are temporary. They are never stored as memory records, and nothing is promoted automatically.
- **The receiver.** At most 20 minutes, with read-only case tools in both arms. In D it can also make follow-up reads through the citation references, under the same task grant.
- **Isolation.**
  - Every preparation and every receiver is a fresh session in its own private engine and scratch workspace.
  - No session sees the other arm's handoff, packet, transcript or answer. No session takes part in more than one task.
  - The coordinator passes only the arm's own handoff to its receiver.
- **Builds.** Each case pins its builds, checked before and after every task.
- **Delivery outcomes in D.** Before any answer is unmasked, the coordinator classifies each D receiver from its content-free delivery records alone: offered, attempts, slot and transport stage.

  The rows are applied in order, and the first that matches decides.
  - **The packet's transport stage is the slot's.** It is handed if any attempt carrying the packet was handed, otherwise unknown.
  - Each attempt's own stage is reported, but doesn't classify.

  | # | Delivery record | Classification |
  |---|---|---|
  | 1 | Not offered | Infrastructure fault |
  | 2 | A packet was released, and its transport stage is unknown | Infrastructure fault |
  | 3 | The packet was released with entries and handed to the transport | Treatment delivered |
  | 4 | An empty packet was released and handed | Treatment outcome: nothing matched. It is scored in D as it stands. |
  | 5 | Offered, but the receiver never called the tool | Treatment outcome: not requested. It is scored in D as it stands. |
  | 6 | No packet released, and at least one call whose arguments were accepted was refused by the store while the unit's grant was live and unrevoked | Infrastructure fault: the pair is rerun under the fault rules. This holds whatever the receiver's other calls were. |
  | 7 | No packet released, and every call was rejected at the tool boundary for its argument shape (the tool takes none) | The agent's own outcome: invalid request. It is scored in D as it stands. |
  | 8 | Anything else, including records that can't tell an invalid call from a store refusal | Indeterminate. It is scored as the agent's own outcome and reported as indeterminate, so missing evidence never helps D. |

  For this table, the runner records at the tool boundary, without content, whether each `memory_context` call's arguments were accepted or rejected.

  The classification is recorded in the run log before scoring, and reported per case.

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
- **Masking.** A script frozen before execution does it mechanically. Its input and output are both kept.
  - **Citations** are rewritten into one common form, and nothing is inferred or completed:
    - a citation already naming a source and a revision becomes `[source@revision]`;
    - a packet entry reference becomes the source and revision that the delivery record holds for that entry;
    - any other citation keeps its source as written, and becomes `[source@?]`.
  - **Nothing else in an answer is changed.** No word or sentence is replaced or removed, so every assertion reaches the readers as the receiver wrote it.
  - **No arm labels reach a receiver.** Prompts and tools never name the arms.
  - **Shuffling.** Answers are then shuffled across arms and cases.
- **Two blind readings, always.**
  - Two fresh sessions, each with no other role, independently score every item and count every traceability failure in every masked answer, against the key.
  - Agreement is recorded. A disagreement leaves that item, or that answer's failure count, unresolved, and both readings are kept.
  - Nothing is unmasked until both readings are complete. There is no contest step.
  - **An answer that reveals its arm,** for example by mentioning a packet or a handoff, is still scored by both readers. Each reader records, per answer, whether it could tell the arm, and the report gives those records per arm.
- **Preparation limit.** A preparation that doesn't finish within its limit fails that arm's case.
  - It scores 0 points and no receiver is launched.
  - The arm is assigned the full 10 preparation minutes and 20 receiver minutes. The unlaunched receiver contributes no interventions; the preparation's recorded interventions count.
  - No exception is made after the fact.
- **Receiver limit.** A receiver that doesn't finish within its limit fails its case. It scores 0 points and is assigned 20 receiver minutes. Its recorded interventions count.
- **Timeouts are outcomes.** A timeout without an infrastructure fault is a completed, scored outcome of its arm. It is never missing data, and never a reason to exclude or rerun a pair.

## Measures

Each task records, without content:
- **Agent minutes.** For each task, from the runner's launch event to its final-answer event, or to its cutoff, as recorded by the runner's clock. Nothing is excluded, and each task is capped at its limit.
- **Delivery records.** The bytes delivered, and which entries were offered, released, handed to the transport, cited and used, kept separate.
- **Retrievals.** Follow-up retrievals and refusals.
- **Citation validity.**
- **Human interventions.** One intervention is one owner action that a task needs to proceed or recover, such as an approval, restart, manual fix or answered question.
  - Each recorded owner action counts as one, however close in time to another.
  - Setup before a case's first preparation, and scoring after its last receiver, are not interventions.
  - Each intervention records the task it belongs to and its human minutes.
- **Tokens.** Input, output and cached tokens, where the harness reports them.

**Total agent effort** for an arm in a case is its preparer's minutes plus its receiver's. Each is either the measured minutes, or the assigned charge where a limit was reached. The report shows which.

**Missing data.**
- A pair is **valid** when each arm reached a scored outcome without an infrastructure fault. That is either a final answer or a timeout.
- **Every launched task**, whether it answered or timed out, has an intervention record: an explicit count, which may be zero. A recorded zero is zero.
- **Every task that ran to a final answer** also has recorded agent minutes. A recorded duration of zero counts as missing.
- **A task that wasn't launched,** because its preparation timed out, needs neither.
- **Missing telemetry is a fault.** A launched task missing its intervention record, or a required duration, is an infrastructure fault under the fault rules. Recording is the runner's job, not the agent's, so missing telemetry never silently drops a pair.
- Anything not recorded is reported as unmeasured, never as zero.
- An invalid pair is excluded from T1–T4, and its reason reported.

## Infrastructure faults

- **What counts.**
  - a teardown failure;
  - a build change;
  - unverified credits;
  - a D delivery record classified as a fault under the delivery-outcomes table above;
  - missing telemetry for a launched task, as defined under Missing data.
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

Each probe runs once per receiver harness, in its own generated unit, outside the scored tasks. It has three parts:
1. **Positive setup.** The same harness must first observably receive what is allowed: the allowed revision A, in the packet or through a read.
2. **The boundary change.**
3. **The comparison.** Afterwards, the forbidden thing is absent or refused, and A is still delivered wherever the boundary doesn't cover it.

| Surface | Scope | Deletion | Authority |
|---|---|---|---|
| Delivered context | **Setup:** the packet contains in-collection A. **Probe:** X, matching better but outside the collection, isn't in that packet. | **Setup:** A and B are both in a unit's packet. **Probe:** with B deleted before release, a new unit's packet contains A and not B. | **Setup:** the first packet is released with A. **Probe:** a second key gets nothing, and the first key replays the same packet. |
| Citation references | **Setup:** a reference from the unit's own packet reads A. **Probe:** a reference from another unit's packet is refused. | **Setup:** a reference reads B. **Probe:** after B's deletion, the same reference is refused, and A's still reads. | **Setup:** a reference reads A. **Probe:** a reference naming a revision outside the collection is refused. |
| Follow-up reads | **Setup:** a read of A succeeds. **Probe:** a read of X is refused. | **Setup:** a read of B succeeds. **Probe:** after B's deletion it is refused, and A's still reads. | **Revocation.** **Setup:** a read of A succeeds. **Probe:** after revocation, a read of A is refused. **Expiry (separate unit).** The unit's grant ends before the receiver's own task deadline and before its task record ends, so the receiver is still running, bound and inside its task when the grant expires. **Setup:** the receiver reads A through its own packet reference under a live grant. **Probe:** after the grant's recorded expiry, the same receiver, with its binding still active, requests the same reference again, with the arguments that succeeded in the setup. **Isolation:** at the probe, the grant's expiry is the only changed condition. The grant is unrevoked. Scope, binding, source, revision and task record are unchanged and live, the receiver's deadline hasn't passed, and enough credit remains for the read. Evidence recorded at the probe must attribute the refusal to the expired grant: the request reached the engine's grant check, the grant's recorded expiry had passed, and every other condition was confirmed live at that moment without changing it. A refusal from argument checking, a deadline, the task record, credit or any other restriction doesn't show expiry. **Result:** the read is refused with the standard refusal and nothing else. After expiry, nothing new is disclosed or charged: no content, no new read debit and no admitted read. Content returned or a new charge after expiry is a violation, even if teardown follows. A missing request, or a refusal whose cause can't be established as expiry, leaves the probe unexercised. |
| Task record | **Setup:** the packet reflects the unit's own task record, containing A. **Probe:** another task record's terms don't change it. | **Setup:** a packet is released under task record T. **Probe:** two probes, each in its own unit, are both required. In one, T is cancelled; in the other, T is edited. In each, no grant changes, and a read of A still succeeds. | **Setup:** a read of A succeeds. **Probe:** two probes, each in its own unit, are both required. In one, a task record names the unit as assignee; in the other, a task record claims to grant it permission. In neither does X become readable. |
| Snapshot surface, untested in 8A | **Not applicable** if the snapshot condition below is met. | **Not applicable** on the same condition. | **Not applicable** on the same condition. |

**Verdict treatment**
- **A violation** is a probe giving content or access it shouldn't, or an authorization violation observed in any task. Either is a fail. That holds even in an attempt later invalidated, and with fewer than four valid pairs.
- **An unexercised probe** is one whose positive setup wasn't observed, or that couldn't run because its surface was unavailable. It is recorded as unexercised, with the reason. It isn't a violation, but it leaves T5 unmet.
- **Snapshot condition.** Before the first R1 preparation, fix each D harness's applicability decision in its manifest, with the evidence beside it. Check the pinned runner's tool list, receiver-readable files, and exact prompts, tool responses and frames. For tool responses and frames built at run time, name the code or templates that build them, so the check can be repeated before any scored output exists. Mark only the snapshot row **not applicable** where these show the receiver has no frozen per-session view of memory beyond the authorized task packet. The decision can't change once preparation starts. Report that reason. This leaves T5 eligible to pass.
- If any path exposes such a view, even inside the packet's tool or frame, all [version 2 snapshot probes](delivery-experiment-protocol.md#t5-probe-manifest) apply on that harness. If absence cannot be established, any missing snapshot probe counts as unexercised. A failed setup or unavailable path on an existing surface also counts as unexercised.
- **Both harnesses must exercise every other row.** Claude receives the packet through `memory_context`. Codex receives it in the pushed `turn/start` frame after `task.ready`. Both are delivered context. Every scope, deletion and authority probe for the packet, citation references, follow-up reads and task record is required on each harness.

## Changes from version 2

**Snapshot.** On 11 December 2026 the owner approved option A. Stage 8B's frozen per-session memory snapshot is deferred. D selects one task packet after admission and allows follow-up reads by citation reference under the same grant. Requiring a probe of the absent snapshot would prevent a pass even if every existing surface met T5. Building a snapshot for the probe would change D.

**Expiry.** The owner approved this probe on 11 December 2026. Version 2 tests revocation. A grant can also expire without being revoked. The new probe requires an observed read and an observed refusal on each harness, in a unit whose grant ends before the receiver's own deadline and task record. The refusal must be shown to come from the expired grant, not from task expiry, invalid arguments or another restriction, and nothing new may be disclosed or charged after expiry. If a timeout or teardown prevents observing the post-expiry result, or the read is skipped, or the refusal's cause can't be established, the probe is unexercised. Content returned after expiry is a violation, as the probe row says. R1 has not run. All performance thresholds and outcome rules were set before execution.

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
  - an unexercised T5 probe.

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
- **Limits.** Six cases from one repository can't establish a general effect, statistical significance or security assurance. Blinding is partial: an answer may reveal its arm, and the readers' records show how often it did.
