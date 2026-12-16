# Codex execution and acceptance

The [study protocol](codex-trial.md) covers one provider, twelve cases and three arms per case. This guide covers the fixed receipt exercise. The [structured decision exercise](codex-actions.md) uses the same scheduler, access guard, journal and readiness checks. It uses **public synthetic fixtures and a scripted model on Windows loopback only**. It cannot make a genuine observation, establish a benefit, register a client or grant execution permission.

## Native qualification

Use Node 24 in a clean worktree with locked dependencies, the registered generated `message_user` client on PATH and a trusted private parent directory outside every Git worktree, including ignored subdirectories. Choose a new directory for each rehearsal. Windows inherits the parent's access controls. The driver freezes the Git tree, installed executable fingerprint, dynamic tools, startup contract, client settings, input snapshots, lookup challenges and schedule.

```powershell
node experiments/shared-memory-p0/rehearse-codex.mjs --generated C:\private\codex-practice-01
```

Retain stdout separately. It contains the root needed for offline replay. Keep the entire output directory private. It includes generated text, route identifiers and native notifications. Keep private records out of Git, issue comments and reviewers' packets. To check a completed run on the same tree without launching a client, supply the exact independently retained root.

```powershell
node experiments/shared-memory-p0/rehearse-codex.mjs --replay C:\private\codex-practice-01 $retainedRoot
```

There is no live switch or external task file. The [public rehearsal](codex-practice.ts) includes a corrected revision, a two-sided dispute, a missing source and an unrelated lexical hit. Never use these cases, grades, timings or nominations as study results.

| Check | Required observation |
| --- | --- |
| [Preflight](codex-execution.ts) | Replay all visible revisions and denial challenges independently in each local projection before assignment. The receiver uses the same [order-independent handler](../codex-qualification/study-access.ts). This exercises the projected inputs, not an authenticated grant. |
| [Native receiver](../codex-qualification/study-receiver.mjs) | New profile, workspace, unit, enrollment and ephemeral thread per slot. Enforce the registered interface and executable before and after the run. Validate the exact startup templates with local paths normalized, owner turn, history, tool names, arguments, response bytes, call IDs and terminal answer. Stop on startup drift. |
| Delivery | A sends only the objective in the owner turn. H and D send the exact P0 frame before it. Reassemble against the frozen request and check actual frame bytes and identity. A real provider would need independent proof of delivery. |
| Lookup | Each native session lists the catalogue, reads its first visible revision if one exists and tries a mismatched key. The script controls this sequence independently of the access handler. The 36 slots issue 36 catalogue calls, 33 successful reads and 36 refused reads. The separate 651 preflight lookups include 585 expected denials. |
| [Meter](codex-collector.ts) | Correlate each scripted response with a logical call or the final action. Reconcile cumulative native usage with the fixed synthetic readings. In this rehearsal 105 calls and 36 final responses give 2,115 fixture tokens. These readings are invented by the scripted endpoint. |
| [Private replay](codex-rehearsal.ts) | Require all 36 slots. A has no packets. H has ten complete deliveries and two empty frames. D has ten complete deliveries, one irrelevant delivery and one empty frame. Count coverage against the predeclared required revisions. Simulate two sheets to test plumbing. The public summary omits any effect estimate and verdict. |

The rehearsal guard is 60 seconds per slot including startup. It never substitutes a 900-second study deadline. Cancellation, uncertain delivery, changed configuration, incomplete accounting and teardown failure stop subsequent dispatch. The [journal](codex-journal.ts) exclusively creates the directory and appends a flushed start before each dispatch. An unclosed start is a possible launch. An interruption retains safe partial counters where available. A failed write may leave an unreadable tail. Preserve the directory and all remaining slots. Never resume it, retry a row, replace missing costs with zero or score a partial batch. Inspect with `readStudyJournal` and the independently retained plan. Only a complete chain with its separately retained root is accepted.

## Preparing a future independent study

The following private controller functions are offline boundaries. They cannot authenticate an auditor, prove a grant, enforce provider billing or authorize a model call. Restrict them to approved generated material. The [integrated audit tests](../../test/p0-codex-adjudication.test.ts) demonstrate the handoff with fabricated records.

1. A separate custodian checks every held-out case, original source, annotation, interruption time, permission and rubric. Freeze binary, runtime, code, role, workspace, limits, selector and two distinct blinded reviewer identities. Use [nominationPackage](codex-nominations.ts) with no seed, nominations or results. Release only the detached items after inspecting their prose. Receive one ordered revision list per opaque key, including explicit empty lists, with measured selection labor. Retain the package digest and then the result of `freezeSelections` independently.
2. Draw a single private random seed after that freeze. Use `allocateStudy` with the original digest. Independently retain the plan, allocation, selection and reviewer commitments. No retries, seed shopping or replacing slow assignments. Keep the schedule private. Run [assessCodexReadiness](codex-readiness.ts) using the exact proposed target. It reports gaps and never grants permission. Matching references are still unverified.
3. Before any future launch obtain separate owner authorization, a qualified subscription build, a reviewed recipient implementing full lookup plus delivery, proof of equivalent actual grants on all three copies and enforceable zero-spend control. Demonstrate independent observation of delivery and usage on that target. Existing account balances, remaining quota and after-the-fact costs do not guarantee zero spend. The current subscription interface does not meet these conditions.
4. A future authorized host must verify access at release and at every call. Keep independently observed pre-packet catalogue and lookup results for every case and arm. The serial scheduler accepts a host adapter, stops on uncertain outcomes and provides no billing authority. A controlled refusal or deadline may only become a scored observation with confirmed terminal state, real measurements and closed calls. The generated receiver deliberately aborts on uncertainty.
5. Retain each original normalized trace and a separate [acquisition record](codex-acquisition.ts). Match session, frame or miss, dispatch clock, actions, logical calls, retry attempts, closures, terminal readings and fee proof. Use distinct proof digests across the batch for every attempt and each known fee, including zero. A shared statement must identify and bind each separate assignment charge. Unknown fees stay unknown. Preserve the evidence and independently held digests in schedule order. Check factual coverage and masking independently.
6. An independent auditor supplies the [grading source and anchors](codex-adjudication.ts). `prepareCodexGrading` recomputes the frozen allocation, checks actual parity logs and acquisition records, replays the private traces and builds the exact sorted blind packets. Give each reviewer only those packets and the opaque handoff digest. Independently validate the redacted prose. Each reviewer uses [sealGrades](codex-grading.ts) and returns an envelope containing the handoff digest and sealed review. Retain both envelope digests before unblinding.
7. Call `adjudicateCodexTrial` with the original anchors, handoff digest and both independently retained envelopes. It replays the checks and applies [P0](trial.md). Record both assessments and disagreements. A disclosure violation fails even without a complete batch. Missing proofs cannot advance the study.

A future live receiver needs independent review and qualification on the authorized recipient. Neither a generated receipt nor an approval string can substitute for that step. No existing R1, subscription, release or deployment permission changes here.
