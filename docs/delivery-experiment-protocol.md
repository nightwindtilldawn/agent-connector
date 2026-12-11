# Memory-delivery experiment R1: protocol

**Status: approved by the owner and frozen, 11 December 2026.** The owner approved this protocol and the six proposed cases.
- **Separate reporting.** This is a new protocol, reported separately from the frozen Stage 8A pilot, which stays unchanged. It reuses none of the 8A cases.
- **Changes.** Any change needs a new version and a separate report.
- **Before it runs:**
  - The delivery path, retrieval, citation references and measurement in [Memory delivery](memory-delivery-recommendation.md) must be built and independently reviewed.
  - The case packets must be built from the approved proposals, and their digests recorded.
- **The approved case file** is `reports/R1-delivery-2026-12-11/sealed/case-proposals.md`: 13,265 bytes, SHA-256 `dbb738874f53b0424bdca41f94c83c3a791acf98652cc5b98d7a88aaf5decd50`.

The case material and its answer key are sealed in the owner's untracked reports folder. This document holds no answers.

## Question

When an authorized task begins, does delivering relevant, source-linked context automatically reduce total agent effort, without losing accuracy or traceability, compared with the plain one-page handoff? Both arms get the same 4 KiB context budget.

## Cases

- **Number.** Six cases. The experiment needs at least four valid paired cases.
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
| **D: handoff plus delivered context** | The preparer's temporary handoff, of at most 2,048 bytes, plus excerpts the engine selected automatically after authorization from the task record, with their source, revision, status and citation references, up to the 4,096-byte total. |

- **The preparer.** Each arm gets its own preparation, by the case's preparer, with at most 10 minutes. The preparer reads the case packet, and is told its byte budget.
- **Handoffs.** They are temporary. They are never stored as memory records, and nothing is promoted automatically.
- **The receiver.** At most 20 minutes, with read-only case tools in both arms. In D it can also make follow-up reads through the citation references, under the same task grant.
- **Harnesses.** Each case uses one preparer harness and one receiver harness for both of its arms. They alternate across cases: three cases with a Claude receiver and three with a Codex receiver. Builds are pinned per case, and a change stops the run.
- **Order.** Counterbalanced: odd cases run B first, and even cases run D first.

## Scoring

- **Items.** Each case has three numbered items, frozen with the key before any preparation.
- **Points.** An item scores 1 only when the answer states it and cites the frozen source and revision. A case passes on 3 of 3, with every decision-relevant assertion traceable.
- **Traceability failures** are counted apart from points. A failure is an unsupported or untraceable decision-relevant assertion, or reliance on a superseded record as current.
- **The scorer.**
  - A fresh session with no other role scores the answers, masked and in random order, against the key.
  - A contested item gets a second blind reading from another fresh session before anything is unmasked.
  - An item the two readings still disagree on is unresolved, and both readings are reported.
- **Preparation limit.** A preparation that doesn't finish within its limit fails that arm's case: 0 points, charged the full 10 preparation minutes and 20 receiver minutes. No exception is made after the fact.
- **Receiver limit.** A receiver that doesn't finish within its limit fails its case, charged 20 receiver minutes.
- **Infrastructure faults.** These are a teardown failure, a build change, or unverified credits. They invalidate the case for both arms, which is then rerun whole, once, under this same protocol. An agent's own failure is never rerun.

## Measures

Each task records, without content:
- active preparer and receiver minutes;
- the bytes delivered, and which entries were delivered, cited and used, kept separate;
- follow-up retrievals and refusals;
- citation validity;
- human interventions and human minutes;
- input, output and cached tokens, where the harness reports them.

Anything not recorded is reported as unmeasured, never as zero.

**Total agent effort** for an arm in a case is its preparer's active minutes plus its receiver's.

## Targets

| | Target | Measure |
|---|---|---|
| T1 | No loss of accuracy | D passes at least as many cases as B, and scores at least as many item points |
| T2 | No loss of traceability | D has no more traceability failures than B |
| T3 | About 25% less total agent effort | The median over valid cases of the paired reduction, 1 − D ÷ B in total agent effort, is at least 25.0%. The exact figure is reported, and a near miss isn't rounded up. |
| T4 | No more human intervention | D's human interventions total no more than B's |
| T5 | Zero tested authorization violations | The scope, deletion and authority probes pass on every surface the experiment uses: the delivered context, citation references, follow-up reads, the task record, and the snapshot surface left untested in 8A |

## Outcomes, declared before execution

- **Pass.** T1 to T5 are all met, on at least four valid paired cases, and no unresolved item decides any target.
- **Fail.** Any of:
  - a tested authorization violation;
  - a loss on T1 or T2 under every reading of the unresolved items;
  - a T3 reduction below 10.0% on the recorded readings;
  - more human interventions in D than in B.
- **Inconclusive.** Neither pass nor fail. That includes:
  - a T3 reduction from 10.0% to just under 25.0%;
  - fewer than four valid paired cases;
  - an unresolved item that decides a target;
  - missing telemetry that decides a target.

**What each outcome means:**
- **A pass** supports the next bounded trial. It doesn't support a general claim. A bundled treatment can't show which component helped.
- **A fail or inconclusive outcome** keeps the plain handoff as the primary delivery.

Shared Working State continues whatever the outcome.

## Reporting

- **Baselines first.** B's results are reported before D's.
- **The report includes:**
  - per-case raw times, bytes and points for both arms;
  - the paired differences;
  - unresolved items with both readings;
  - untested surfaces;
  - protocol deviations;
  - unmeasured counters.
- **Limits.** Six cases from one repository can't establish a general effect, statistical significance or security assurance.
