# R1 measurement components

These are the parts of the R1 runner that can be built and checked without running anything. They implement the frozen [protocol, version 3](../../docs/delivery-experiment-protocol-v3.md). The protocol's text is binding; where code and text differ, the text wins.

**Status:**
- **Implementation:** these components are done.
- **Independent review:** Codex requested changes; all nine findings are addressed, and re-review is pending.
- **Live orchestration:** not built. Nothing here launches a session, reads the sealed case file or runs R1.

**Genuine execution has two more requirements.** It needs a separately reviewed launcher entry point. The existing subscription restriction and the purchased-credit refusal stay unchanged. Nothing in this folder grants a launcher anything.

## Three phases, kept apart

| Phase | Folder | What it does | When |
|---|---|---|---|
| Preparation | `preparation/` | The individual pre-run checks. The one complete, sealed preflight. The execution-authorization gate. | Before the first preparer is launched, and again immediately before execution |
| Execution | `execution/` | Task records and measures. Delivery-outcome classification. The seam that requires a preflight and a permit. | While tasks run. Every D receiver is classified before any answer is unmasked |
| Evaluation | `evaluation/` | Masking and shuffling. Targets T1 to T4 under both readings. T5 from probe results and the sealed preflight. The declared outcome. | After every task, and only once both blind readings are complete |

`protocol.ts` and `probes.ts` hold the frozen values all three phases share:
- `protocol.ts` has the limits, thresholds, the assignment table and the case file's recorded digest.
- `probes.ts` has the T5 probe manifest, and the format, location and required evidence coverage of the snapshot decision manifests.

Nothing reads a threshold or limit from the environment, a flag or a file. Changing one needs a new protocol version.

### Preparation

- **`prerun.ts`** holds the individual checks. No subset of them is a preflight.
- **`preflight.ts`** is the one complete preflight. It requires every check:
  - the protocol's frozen status and digest;
  - that the assignment and probe manifest match the frozen tables;
  - the approved case file;
  - all six case packet digests;
  - both installed builds against their registered pins;
  - both harnesses' snapshot decision manifests. Each must be committed at its path in `snapshot-decisions/`, and its evidence must be taken against the pinned build.

  **Sealed result.** Only this module can mint a preflight, so a hand-built or copied object isn't one. A preflight missing any check, or with any check failing, isn't successful. In tests a preflight can't succeed, because the approved case file is never read there.
- **`authorization.ts`** is the owner's execution-authorization gate.
  - **The record.** The gate reads the owner's record file itself. The file must be outside the repository checkout. It names the protocol's id, version and digest, an id, a statement, a window of at most 30 days, and a scope: cases, harnesses, whether probes may run, and at most two attempts per case.
  - **Retention.** The first use retains a copy of the record. Other content under the same id is refused, and from then on so is the id.
  - **The clock.** It must be at or after the issue time, before the expiry, and never behind a logged use.
  - **Reservation.** Each semantic use is reserved atomically, by an exclusive-create file named by a canonical use key built field by field. A case attempt or probe is used once, under any authorization, even with concurrent callers.
  - **Logging.** The reservation and the log entry each hold the full record, its scope and the use. Refusals are logged too, and only into the owner's state folder.
  - **Fails closed.** Anything absent, malformed, out of window, out of scope, exhausted or changed is refused, and a use that can't be reserved and logged doesn't happen.

  No real authorization exists in the repository.

### Execution

- **`delivery-outcome.ts`** classifies a D receiver using the protocol's eight-row table, first match deciding. It reads two kinds of evidence:
  - the engine's content-free records, from `ClaudeTaskReads.contextRecords`;
  - the runner's boundary record of each call: its request id, its initiator, and whether it was accepted, plus whether the record is complete.

  Evidence is correlated, never assumed:
  - **Row 6** needs a store refusal under a live grant, and a boundary acceptance of the same request from the same initiator.
  - **Row 7** needs a unanimous shape rejection for the same requests, on a complete record.
  - **Rows 2 to 4.** A packet is handed only on the slot's own word, for the slot's own request.
  - **Row 5** needs a complete record. A push grant with no adapter attempt is reported explicitly.

  Contradictory or incomplete records fall to row 8, so missing evidence never helps D.
- **`records.ts`** defines the `r1-task/2` record and applies the protocol's rules:
  - **Cutoffs are enforced.** A late answer or handoff is a timeout. What arrived is partial output, kept and reported, never scored.
  - **Missing telemetry is a fault**, absent or null, never a zero. A receiver left unlaunched after a successful preparation is a missing task.
  - **Time** is kept in whole milliseconds.
  - **Faults.** A fault reruns the pair once, as the same case, on restored builds. Each assigned case is counted once, and task harnesses must be the assigned ones.
  - **Delivery measures** are kept separate: packet bytes, and released, handed, cited and used entries, with the citation check's counts. Unmeasured values are explicit.
- **`seam.ts`** is the interface live orchestration must implement. `requireAuthorized` refuses to act without a sealed, successful preflight and a permit for that exact use. Nothing implements the interface yet.

### Evaluation

- **`mask.ts`** applies the citation grammar `r1-citations/2`, which must be fixed together with the receivers' prompts.
  - It masks every packet citation the engine's own citation check recognizes, and `[source@revision]` citations that stand on their own.
  - Only the reference token changes. A quote inside a citation stays word for word, for the readers.
  - Brackets that aren't citations are never changed: `values[1.5]`, `[docs/a.md]`, a checkbox, a link.
  - Answers are shuffled by a recorded seed. Readers get only ids and masked text.
- **`targets.ts`** computes T1 to T4 on valid pairs.
  - Each assigned case counts at most once.
  - Unresolved items and failure counts are judged under the two extreme readings. Every target is monotone, so these decide exactly as every combination would. A test checks this against exhaustive enumeration.
  - T3 compares exact fractions, and keeps each reduction's and the median's numerator and denominator for the report.
  - `outcome` applies the Fail, Pass and Inconclusive rules as declared.
- **`t5.ts`** evaluates the probe results and decides T5.
  - Each probe must run in its own generated unit.
  - **Expiry probe.** It passes only when every isolation condition is affirmatively established, and the standard refusal was observed with no disclosure or charge observed.
  - **Expiry violations.** Content, access, a debit or an admitted read after expiry is a violation. A refusal of another form, with no disclosure or charge observed, leaves the probe unexercised.
  - **Snapshot row.** It's not applicable on a harness only through a sealed, successful preflight that ran before the first preparation.

## Tests

The tests are `test/r1-*.test.ts`. They use synthetic data only. The manifest and assignment checks read the frozen protocol from `docs/`.
