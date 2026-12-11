# R1 measurement components

These are the parts of the R1 runner that can be built and checked without running anything. They implement the frozen [protocol, version 3](../../docs/delivery-experiment-protocol-v3.md). The protocol's text is binding; where code and text differ, the text wins.

**Status:**
- **Implementation:** these components are done.
- **Independent review:** pending.
- **Live orchestration:** not built. Nothing here launches a session, reads the sealed case file or runs R1.

## Three phases, kept apart

| Phase | Folder | What it does | When |
|---|---|---|---|
| Preparation | `preparation/` | Pre-run checks. The execution-authorization gate. | Before the first preparer is launched, and again immediately before execution |
| Execution | `execution/` | Task records and measures. Delivery-outcome classification. The seam for live orchestration. | While tasks run. Every D receiver is classified before any answer is unmasked |
| Evaluation | `evaluation/` | Masking and shuffling. Targets T1 to T4 under both readings. T5 from probe results. The declared outcome. | After every task, and only once both blind readings are complete |

`protocol.ts` and `probes.ts` hold the frozen values all three phases share:
- `protocol.ts` has the limits, thresholds, the assignment table and the case file's recorded digest.
- `probes.ts` has the T5 probe manifest and the snapshot decision record.

Nothing reads a threshold or limit from the environment, a flag or a file. Changing one needs a new protocol version.

### Preparation

- **`prerun.ts`** checks:
  - the protocol text: its frozen status line and its digest;
  - that the assignment and probe manifest match the frozen tables;
  - the approved case file's size and digest;
  - each case packet against its recorded digest;
  - that the installed builds are the pinned, registered ones.

  Every input is passed in. The module never opens the case file.
- **`authorization.ts`** is the owner's execution-authorization gate. The formal experiment can run only under a record that names:
  - this protocol's id, version and digest;
  - an id and a statement;
  - a bounded window, at most 30 days;
  - a scope of cases, harnesses, whether probes may run, and at most two attempts per case.

  **Logging.** Every use is logged durably before it's permitted. A use that can't be logged doesn't happen. A case attempt or probe is used once, under any authorization.

  **Refusals.** Anything absent, malformed, expired, out of scope or exhausted is refused. So is a record whose content changed under the same id.

  **Other safeguards still apply.** The gate adds to them and doesn't replace them:
  - the launchers' entry-point allowlists for subscription delivery;
  - the refusal of purchased credits;
  - the pinned builds.

  Letting an R1 runner launch genuine sessions needs its own reviewed change to those allowlists. No real authorization exists in the repository.

### Execution

- **`delivery-outcome.ts`** classifies a D receiver using the protocol's eight-row table. The rows apply in order, and the first match decides.
  - It reads the engine's content-free records from `ClaudeTaskReads.contextRecords`, plus the tool boundary's accepted or rejected record of each call.
  - Records that disagree, or that lack a grant state, fall to row 8, indeterminate, so missing evidence never helps D.
- **`records.ts`** defines the `r1-task/1` record and applies the protocol's rules:
  - agent time is in whole milliseconds, measured to the final answer or assigned at the limit;
  - missing telemetry is a fault, never a zero;
  - a preparation timeout assigns both limits;
  - a fault reruns the pair once on the restored builds;
  - interventions are counted only for the valid attempt, but reported for every attempt;
  - violations count in every attempt.
- **`seam.ts`** is the interface live orchestration must implement, with its obligations. Nothing implements it yet.

### Evaluation

- **`mask.ts`** rewrites citations into `[source@revision]` or `[source@?]`.
  - A packet reference maps only through the delivery record's handed entries.
  - Nothing else in the answer changes, and both the input and output are kept.
  - The citation grammar, `r1-citations/1`, must be fixed together with the receivers' prompt.
  - Answers are shuffled by a recorded seed. Readers get only ids and masked text.
- **`targets.ts`** computes T1 to T4 on valid pairs.
  - Unresolved items and failure counts are judged under the two extreme readings. Every target is monotone, so these decide exactly as every combination would, and a test checks this against exhaustive enumeration.
  - T3 uses exact fractions, so a near miss is never rounded.
  - `outcome` applies the Fail, Pass and Inconclusive rules as declared.
- **`t5.ts`** evaluates the probe results and decides T5.
  - **Expiry probe.** It passes only on evidence that the request reached the grant check after the recorded expiry, with every other condition confirmed live.
  - **Expiry violations.** Content, a new debit, a new admitted read, or anything beyond the standard refusal after expiry is a violation.
  - **Snapshot row.** It's not applicable on a harness only when that harness's decision is `absent`, was fixed before the first preparation, and has complete evidence.

## Tests

The tests are `test/r1-*.test.ts`. They use synthetic data only. The manifest and assignment checks read the frozen protocol from `docs/`.
