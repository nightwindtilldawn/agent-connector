# Stage 8A · Observation candidates

This step moves the synthetic structured proposal into the product ledger and the owner workbench. It implements the first part of design §5 step 2 and the candidate part of step 3. A Connector-launched Claude task may file an **unverified observation**: a typed reference to an exact span of a shared evidence revision it is authorized to read. The generated-data loopback harness enables it, and so does a deployment marker that names the observe profile. Neither the normal engine nor a marker naming the read profile offers it. [Real-data rollout](#real-data-rollout) [Synthetic fixture](stage-8a-structured-proposal.md) · [Stage 8 design](stage-8-design.md#5-minimal-implementation-after-approval)

## What a candidate is

A candidate stores references only: enrollment, collection, audience, source item, revision, SHA-256 digest, half-open code-point offsets, author unit and time. It holds no copied text. The workbench reads the excerpt from the cited revision when the owner opens the list. The kind is always `observation`, and the agent sees the verification facet as `unverified`. Nothing in this path changes a revision, a collection, a verification facet or governance state.

| Rule | Behavior |
|---|---|
| Authority | `propose` is a third grant operation. The owner chooses it per task in the workbench (**Allow unverified observations for this task**). The box clears when a task starts, so the next task is read-only unless the owner ticks it again. It is offered only when the engine was built with observations. The private `claude-memory` transport declares `memory_propose` only in that case, because tool discovery happens before binding. |
| Input | Exactly `revision`, `digest`, `start`, `end`. The span must be nonempty after trimming, at most 256 code points, and inside the cited text. |
| Source | The revision must be in the task's current shared collection with a matching digest. A superseded, private, deleted or other-project revision is refused. |
| Retries | The engine's per-call idempotency key is the unit-scoped request ID. The same finding replays the original candidate only while the caller is still authorized. A different finding under the same key is a conflict. |
| Deduplication | The same span of the same revision for the same receiving audience resolves to the existing candidate for any unit. The agent sees its status, including `dismissed`. A different audience gets its own candidate. |
| Limits | 10 requests per unit and 50 new candidates per project in any 8-hour window, counted across re-enrollments of the same project root. These defaults exist for synthetic qualification. Real-data limits need owner approval. |
| Commit | One `BEGIN IMMEDIATE` transaction. Immediately before commit the engine rechecks the live caller, the grant and the cited revision. Any change rolls back both the candidate and the request record. |
| Audit | Content-free: the unit, an enumerated outcome (`candidate`, `duplicate`, `replayed`, `conflict`, `limited`, `unavailable`) and, on success, the candidate ID. |

## Owner review

Knowledge settings show **Agent observations** below evidence search once a candidate exists. Each entry shows the cited excerpt, **Unverified** or **Dismissed**, the source item, revision and character range, the proposing task and the time. An entry is marked **Source since corrected** after a correction. When the owner deletes the record or erases the enrollment, the excerpt becomes **Cited text unavailable** and the stored digest is cleared. **Dismiss** sets an entry aside and is audited once. It changes no source. The list checks the active enrollment in the same database snapshot as its rows. Owner routes: `GET /api/v1/knowledge/candidates?enrollment=…&before=…` and `POST` `{ action: "dismiss", enrollment, id }`.

## Evidence

On Windows with Node 24:

```powershell
node --test test/knowledge-candidates.test.ts test/claude-memory-admission.test.ts test/knowledge-claude-pilot.test.ts test/knowledge-claude-read-launch.test.ts test/workbench-auth.test.ts
node experiments/knowledge-workbench/check.mjs --claude-observations
```

The unit tests cover:

- the v12 → v13 upgrade granting no proposal authority;
- deduplication scoped to the receiving audience;
- the enrollment check sharing the page's read snapshot;
- input, authorization and superseded-source refusals;
- replay and conflict;
- deduplication across units and dismissed status;
- both limits, including re-enrollment and window expiry;
- loss of trust, enrollment or grant, and expiry;
- rollback when authority changes before commit;
- owner deletion, correction and erase;
- dismissal audit and paging.

They also check that the tool and argv tool list appear only when enabled, and that the observe launch profile differs from both read profiles.

The Electron check runs a stand-in launcher that proposes one span. The owner opts in, sees the unverified entry and dismisses it. A second task without a new opt-in has no proposal authority. The section disappears after withdrawal. The plain and `--claude-pilot` modes confirm that a read-only engine offers no observation controls.

The Electron check runs from a copy outside the project folder, because Electron does not start under that folder's low integrity label.

**Native qualification, 10 December, Claude CLI 2.1.341.** Two native arms ran:

- **Generated:** `node experiments/claude-qualification/workbench-read-check.mjs observe` enables observations in the generated loopback workbench and opts the task in. A scripted model searches, reads and calls `memory_propose` through the relay. The check verifies the receipt, the owner-visible entry, the unchanged read debits and the content-free audit. Without `observe`, the same runner checks that a read-only task files nothing.
- **Genuine:** `--run-subscription-observe` runs the deployment's own observe-profile launcher against the dedicated first-party subscription on generated records. The real model searched, read the exact revision and filed an observation on the instructed span. It then replied with the candidate ID from its receipt. The owner page showed the same candidate, the audit recorded only the unit, outcome and candidate ID, and the task ended with zero active units.

Both arms passed. The genuine arm surfaced 2.1.341's new `thinking_tokens` event, which is now tolerated in its exact content-free shape. [Compatibility qualification](claude-compatibility.md)

## Real-data rollout

On 10 December the owner approved bounded real-data observations within the Agent Connector project's explicitly shared **Task evidence** collection, subject to this qualification and independent review. The approval keeps these limits:

- 10 observation requests per unit;
- 50 new candidates per project in any 8-hour window.

Observations stay unverified and cannot change authoritative knowledge or governance.

To enable it, the deployment marker names the observe profile instead of the read profile. Its pinned project, enrollment and collection stay the same. [Marker format](../experiments/claude-qualification/subscription-profile.md#pinned-desktop-and-cli-deployment) The owner then trusts the observe profile once in Knowledge settings. Each task stays read-only unless the owner ticks **Allow unverified observations for this task**.

The observe profile allows six model turns instead of four: search, read, up to three observations and the answer. The 90-second native deadline is unchanged. Restoring the marker's read profile ends observation access. Read access continues after the owner trusts that profile again.

## Still owner-gated

- Conflict reports (`memory_report_conflict`), privacy filtering of free text and the fixed mechanical check. This store accepts no free text.
- A second qualified adapter (Codex), the D4 two-harness handoff and the frozen pilot.
