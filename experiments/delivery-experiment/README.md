# R1 measurement components

These are the parts of the R1 runner that can be built and checked without running anything. They implement the frozen [protocol, version 3](../../docs/delivery-experiment-protocol-v3.md). The protocol's text is binding; where code and text differ, the text wins.

**Status:**
- **Implementation:** these components are done.
- **Independent review:** by Codex. The verdict for each revision is on pull request #126.
- **Live orchestration:** not built. Nothing here launches a session, reads the sealed case file or runs R1.

**Genuine execution has more requirements.** It needs a separately reviewed launcher entry point. The existing subscription restriction and the purchased-credit refusal stay unchanged. Nothing in this folder grants a launcher anything.

## How a genuine run is authorized

**Decided by the owner on 12 December 2026: the owner approves each run on the planning board, and the engine's ledger holds the record and enforces it.** [Owner authorization of operations](../../docs/operation-authorization.md) has the design and its limits. The engine, its routes and the board are merged and [accepted at runtime](../operation-acceptance/README.md).

Nothing in this folder uses that yet. The gate in `preparation/authorization.ts` is the earlier mechanism, a record file the owner keeps outside the checkout, which the board replaces. Its production form still refuses every use (`OWNER_BINDING` is `null`), so no permit for a genuine run can exist from merged code. The runner that asks the board isn't merged and isn't independently approved.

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
- **`receiver-inventory.ts`** lists everything a receiver can see on each harness, taken from the pinned runner's own registries and builders:
  - **Claude:** the case tools, `memory_context` and `memory_read_reference`, the relay's tool list, and the prompts.
  - **Codex:** the case tools and `memory_read_reference`, the `thread/start` and `task.ready` frames, the packet-bearing `turn/start` frame, and the prompt.
  - **Task prompt.** On both harnesses the receiver's task prompt names every source that builds it: the launcher that sends it, `claude-read-pilot.ts` that composes `task.prompt`, `protocol.ts` with the shared citation instruction, and the R1 receiver prompt builder, `execution/receiver-prompt.ts`. Codex's `turn/start` carries the prompt too, so it names the same builders.

    Live orchestration isn't built, so the R1 receiver prompt builder doesn't exist yet. A builder that doesn't exist has no digest, so no snapshot decision can establish absence until that builder is written, reviewed and verified. Until then all four snapshot probes stay required.
  - **Payload builders.** Each surface carrying the packet or a read names the files that build that content: `task-reads.ts` builds the packet entries and read payloads, `context-selectors.ts` selects the entries and their spans, `pinned-source.ts` projects a read's evidence, and `tool-text.ts` renders the text.

  A snapshot decision establishes absence only if its evidence covers this whole inventory:
  - every inventory tool is listed;
  - every surface names each code file and template that builds it, at the digest the preflight computes from this checkout, never at one the evidence asserts;
  - every file a receiver can read, each built case packet, is listed at the digest the preflight computes.

  Anything missing or unverified leaves all four snapshot probes required on that harness.
- **`authorization.ts`** is the owner's execution-authorization gate.
  - **Production gate.** `productionGate()` takes no caller input but the use. It derives the record's path, its state folder, the repository root and the clock itself, from fixed locations. A caller can't point it at another record, or reset its reservation history by naming another folder. It refuses everything until the owner binding is configured, and none is: the planning board replaces this mechanism (see "How a genuine run is authorized" above).
  - **Test gate.** `testGate(config)` is a separate constructor with injected locations and clock, for synthetic tests. Its permits are test permits, which execution refuses. A test checks that no other module in this folder refers to it.
  - **Provenance.** Production provenance is module-private. Only `productionGate()` makes a production gate, and a gate built through an instance's constructor is a test gate. The owner binding is enforced at issuance and again in `requireAuthorized`.
  - **The checkout boundary.** A path is outside the checkout only when its relative path climbs out by an exact `..` component, or is on another drive.
  - **The record.** The gate reads the owner's record file itself. The file must be outside the repository checkout. It names the protocol's id, version and digest, an id, a statement, a window of at most 30 days, and a scope: cases, harnesses, whether probes may run, and at most two attempts per case.
  - **Retention.** The first use retains a copy of the record. Other content under the same id is refused, and from then on so is the id.
  - **The clock.** It must be at or after the issue time, before the expiry, and never behind a logged use.
  - **Reservation.** Each semantic use is reserved atomically, by an exclusive-create file named by a canonical use key built field by field. A case attempt or probe is used once, under any authorization, even with concurrent callers.
  - **Logging.** The reservation and the log entry each hold the full record, its scope and the use. Refusals are logged too, and only into the owner's state folder.
  - **Consumption.** A permit is bound to its authorization's window, and consumed at use, in the same state folder. A probe permit covers exactly one probe run. A case-attempt permit covers its four tasks, each arm's preparer and receiver, each exactly once, recorded per task. A late or repeated use is refused and logged.
  - **Fails closed.** Anything absent, malformed, out of window, out of scope, exhausted or changed is refused, and a use that can't be reserved and logged doesn't happen.

  No real authorization exists in the repository.

### Execution

- **`delivery-outcome.ts`** classifies a D receiver using the protocol's eight-row table, first match deciding. It reads two kinds of evidence:
  - the engine's content-free records, from `ClaudeTaskReads.contextRecords`;
  - the runner's boundary record of each call: its request id, its initiator, and whether it was accepted, plus whether the record is complete.

  Evidence is correlated, never assumed:
  - **Rows 2 to 4.** Only the slot's stage classifies, as the protocol declares. Each attempt's stage is reported. Where attempts disagree with the slot, the disagreement is reported as a separate `discrepancies` field, and never changes the row.
  - **Row 5** needs a complete record. A push grant with no adapter attempt is reported explicitly.
  - **Row 6** needs a store refusal under a live grant, and a boundary acceptance of the same request from the same initiator.
  - **Row 7** needs a unanimous shape rejection for the same requests, on a complete record.

  Release evidence without its slot leaves the release state unestablished, so it is row 8, never rows 5 to 7. Anything else falls to row 8, so missing evidence never helps D.
- **`records.ts`** defines the `r1-task/2` record and applies the protocol's rules:
  - **Cutoffs are enforced.** A receiver's answer counts only before its cutoff: one at exactly 1,200,000 ms is late. A late answer or handoff is a timeout. What arrived is partial output, kept and reported, never scored.
  - **Missing telemetry is a fault**, absent or null, never a zero.
  - **Violation counts.** Only established violations count: a valid count above zero, or a recorded violation event, whichever is larger. A missing, unparsable, fractional or negative count is never read as a violation, rounded or invented.
  - **Unmeasured safety telemetry.** A malformed violation count is reported as unmeasured, with its case, attempt, arm and role. It changes nothing v3 decides: pair validity, reruns after faults and T1 to T4 stand as v3's rules give them. A receiver left unlaunched after a successful preparation is a missing task.
  - **Time** is kept in whole milliseconds.
  - **Faults.** A fault reruns the pair once, as the same case, on restored builds. Each assigned case is counted once, and task harnesses must be the assigned ones.
  - **Delivery measures** are kept separate: packet bytes, and released, handed, cited and used entries, with the citation check's counts. Unmeasured values are explicit.
- **`seam.ts`** is the interface live orchestration must implement. `requireAuthorized` is called before each task or probe run. It refuses to act without a sealed, successful preflight and a production permit for that exact use, and it consumes the step through the gate, once, in the authorization's window. Nothing implements the interface yet.

### Evaluation

- **`mask.ts`** applies the citation grammar `r1-citations/9`, the same for every case. Its syntax is frozen together with the receivers' shared citation instruction, `RECEIVER_CITATION_INSTRUCTION` in `protocol.ts`, which both arms' receiver prompts use word for word.
  - It masks every packet citation the engine's own citation check recognizes, and `[source@revision]` citations that stand on their own.
  - A standalone source without a revision becomes `[source@?]`. The revision is never inferred. A source is one of:
    - a canonical UUID, the form of the engine's source and revision identities;
    - a path or name in the case's source inventory, such as `docs/a.md`, `README` or `docs/notes`;
    - any other archive-form path that ends in a known file extension or is a well-known dotfile, such as `src/b.ts` or `.gitignore`: a citation of a file the case doesn't have. Other names with a dot or a slash, such as `[v2.x]`, `[0..n-1]`, `[24/7]`, `[IO.Path]` and `[Node.js]`, stay as written.
  - **What counts as prose** is decided by parsing the whole answer as GitHub-flavoured Markdown.
    - These are left exactly as written: code spans and blocks, HTML tags and blocks, the content of HTML code elements, link reference definitions, images, autolinks, task checkboxes, footnote references and labels, and a link's brackets, destination, title and label.
    - A link's text is prose. Brackets that only look like a link, such as `[docs/a.md][b]` with no definition of `b`, are prose too.
    - A backslash-escaped bracket is literal text, not a citation.
    - The parser only locates text. Rewrites are made in the original answer at its own offsets, and every other character is kept.
  - **Packet entry references** are the one exception: the engine counts them wherever they stand, code and links included, so the masker rewrites them there too. The engine's own count covers packet entry references only, never `[source@revision]` citations.
  - **Source inventory.** It is generated mechanically from the case packet's file list. It holds every path and its last segment, is the same for both arms, and is used only to recognize citations.
  - Only the reference token changes. A quote inside a citation stays word for word, for the readers. One thing in it changes: a packet entry reference, which names nothing a reader could check and which only one arm can have.
  - Brackets that aren't citations are never changed: indexing such as `values[1.5]`, a checkbox, a Markdown link, code, and ordinary bracketed prose. A citation written inside such a bracket is still one.
  - Answers are shuffled by a recorded seed. Readers get only ids and masked text.
- **`targets.ts`** computes T1 to T4 on valid pairs.
  - Each assigned case counts at most once.
  - Unresolved items and failure counts are judged under the two extreme readings. Every target is monotone, so these decide exactly as every combination would. A test checks this against exhaustive enumeration.
  - T3 compares exact fractions, and keeps each reduction's and the median's numerator and denominator for the report. Both arms need positive effort; a zero is missing.
  - `outcome` applies the Fail, Pass and Inconclusive rules as declared. If any violation count is unmeasured and the rules give a Pass, it reports an **uncertified Pass**. That result is blocked until the unmeasured telemetry is resolved, and it lists the affected records. Inconclusive and Fail are reported as computed.
  - **Progression.** An uncertified Pass is its own outcome, with `certified: false`. The only check that gates progression is `authorizesProgression`. It accepts only a certified Pass that `outcome` computed, never a copy or a relabelled object.
- **`t5.ts`** evaluates the probe results and decides T5.
  - Each probe must run in its own generated unit.
  - **Expiry probe.** It passes only when every isolation condition is affirmatively established, and the standard refusal was observed with no disclosure or charge observed. The conditions cover every other restriction the engine's grant check applies: the trust epoch, the collection, the enrollment's permission and revocation. They also cover the source revision's continued visibility, with timing showing they were observed between the request and the reply.
  - **Expiry violations.** Content, access, a debit or an admitted read after expiry is a violation. A refusal of another form, with no disclosure or charge observed, leaves the probe unexercised.
  - **Snapshot row.** It's not applicable on a harness only through a sealed, successful preflight that ran before the first preparation.

## Development dependencies

The masker uses three packages, pinned to exact versions, as development dependencies only. Nothing in `src/`, `app/` or `web/` imports them. The owner approved them on 12 December 2026, subject to this check, made the same day:

| Package | Version | Use |
|---|---|---|
| `mdast-util-from-markdown` | 2.1.0 | Parses an answer, with the offset of every node |
| `mdast-util-gfm` | 3.1.0 | Reads GitHub-flavoured nodes |
| `micromark-extension-gfm` | 3.0.0 | Recognizes GitHub-flavoured syntax |

- **Provenance:** the `syntax-tree` and `micromark` projects on GitHub. npm's registry signatures verified for every installed package.
- **Maintenance:** each is its project's latest release. Each had 84 to 109 million weekly downloads.
- **Footprint:** 57 packages in all, about 4 MB on disk, every one marked development-only in the lockfile. No package that was already installed changed.
- **Licenses:** all MIT.
- **Known vulnerabilities:** none, by `npm audit`. None has an install script.

## Tests

The tests are `test/r1-*.test.ts`. They use synthetic data only. The manifest and assignment checks read the frozen protocol from `docs/`.
