# Structured Codex action qualification

This is a generated acceptance exercise for [protocol 1](codex-trial.md). It tests the native client, delivery and observation of a **decision with citations**. All cases, H choices, answers, usage and grading sheets are public practice material. Do not reuse them in a measured trial. The [shared readiness inventory](codex-readiness.ts) excludes these practice cases. The production launcher, subscription registry, permission policy, real knowledge store, R1 and the existing decision rules are unchanged.

## Run and independently replay the generated exercise

Use a clean Windows checkout with Node 24, the locked dependencies and the [registered build](../codex-qualification/compatibility/0.177.4.json) on PATH. Use a trusted private parent directory outside every Git worktree, including ignored subdirectories. Choose a new directory for each exercise. Windows directory permissions come from its parent.

```powershell
$driver = "experiments/shared-memory-p0/codex-action-exercise.ts"
$folder = Join-Path $env:TEMP ("p0-actions-" + [guid]::NewGuid())
$report = node $driver --generated $folder | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw "Preserve the interrupted batch" }
$report
node $driver --replay $folder $report.root
```

Retain the report and its root separately from the directory. An auditor needs the same source tree, the private directory and the original root. Replay runs offline. It checks the shared append-only journal and all file names, commitments, issued assignments, distinct routes, actual calls, returned bytes, frame assembly, timing, token snapshots, decisions, masks and both mechanical sheets. Replacing both the directory and the supplied digest defeats a local commitment. No hash establishes custody or human independence.

The default offline tests include all 36 rows and intentional substitutions. The native control cases are opt-in.

```powershell
node --test "test/p0-codex*.test.ts" test/p0-trial.test.ts
$previous = $env:AC_P0_GENERATED_RECEIVER
$env:AC_P0_GENERATED_RECEIVER = "1"
try { node --test test/p0-codex-receiver.test.ts }
finally { $env:AC_P0_GENERATED_RECEIVER = $previous }
```

## What the checks establish

1. [Selection](codex-action-selection.ts) projects only the common task and visible history to H. The separate selector returns revision IDs, including empty nominations, and time. The controller binds these choices and the rubric before drawing the seed. [Lookup](codex-action-lookup.ts) checks complete history including corrections, visible annotations, exact keys, hidden canaries and denials on three disposable projections per case.
2. [Execution](codex-action-exercise.ts) records each start before dispatch and each observation before advancing. Each new unit and enrollment is a generated route identifier with no grant authority. The [shared scheduler](codex-execution.ts), [lookup guard](../codex-qualification/study-access.ts) and [journal](codex-journal.ts) bind the per-assignment limit, current projection and cancellation signal. The same prompt and full lookup are available to all arms. A receives no frame. H and D use the existing 2,048-byte assembler. The common prompt specifies the actual catalogue, lookup and citation interface because the shared frame prefix mentions reference handles.
3. [Receiver](codex-receiver.ts) verifies the exact registered 0.177.4 executable and `message_user` surface. Each assignment gets a new local endpoint, disposable home, empty workspace, ephemeral read-only thread and separate process. These directories share the Windows user identity. The scripted peer checks startup, complete ordered tools, model, reasoning, exact prompt and frame. Each continuation must repeat the full preceding input, including every call and result ID. It has no remote endpoint or account option. A 60-second practice watchdog stops a stalled client before the protocol deadline. The generated peer enforces up to three calls and 60 scripted tokens before emitting responses.
4. [Measurement](codex-action-meter.ts) joins the controller clock, native calls, replies, action texts, cumulative usage and terminal summary. [Script verification](codex-action-audit.ts) separately reconstructs expected calls, results and final citations. The four scripts cover early abstention, digest denial, last-revision lookup and multiple reads. Script choice stays constant within each case. The expected totals are 36 finished assignments, 84 calls and 1,800 scripted tokens. Six scripted rechecks exercise grounding with both required citations. The [controller](codex-action-controller.ts) charges selection and startup from dispatch, reports preparation time separately and uses zero human labor and zero paid fees for generated practice only.
5. [Grading](codex-action-grading.ts) accepts constrained decision JSON, normalizes unknown citations and withholds malformed prose. It joins every action to a cumulative reading, releases only sorted masked packets, and validates both retained sheets before the private scorer runs. Practice uses two mechanical copies to check the plumbing. The public report omits any effectiveness verdict.

Stop with Ctrl+C. A partial launch, missing events, stale source, exceeded budget, unexpected operation or unconfirmed shutdown invalidates the entire exercise. An interrupted trace with an open call is ineligible for scoring even when token usage is known. Preserve the private folder, including any partial observations and remaining scheduled IDs. A start without a record is an unresolved launch. Never resume, discard a failed row or reinterpret a short stop as a full deadline. Keep every original assignment for the protocol audit, including censored outcomes when their telemetry is complete.

## Why a formal run remains blocked

| Prerequisite | Evidence still needed |
| --- | --- |
| Independent sign-off | Review the integrated source and generated reports. Match the reviewed tree with the merge candidate and target. Require green Windows CI. |
| Authorized genuine recipient | The [subscription registry](../../src/knowledge/codex-subscription-builds.json) lacks this build. The [existing genuine launcher](../../src/knowledge/codex-task-launcher.ts) excludes the namespaced surface. A separately approved genuine qualification must prove the actual provider, tools, delivery, variable actions, cumulative and terminal usage, fresh profiles, cache isolation and teardown. The scripted endpoint supplies its own usage and visibility into the model request. An authenticated recipient needs equivalent independently verifiable observations, route-bound synthetic grants with revocation and original fee evidence. |
| Enforceable billing | The [account preflight](../../docs/stage-8a-codex-app-server.md#genuine-recipient) cannot prevent a mid-turn transition to credits. Require an enforceable no-overage arrangement and a known final charge for every assignment. Unknown or nonzero fees cannot establish eligibility under the current zero-fee ceiling. |
| Trial custody and approval | Obtain fresh private generated cases, independently screened labels, cutoffs, criteria and meaningful tasks, a separate H selector, independent audit and masking, two distinct blinded reviewers and separately held commitments. Freeze the actual response format, client, model, usage limits and run-specific settings before allocation. Obtain explicit owner authorization for the formal run. |

The structured practice task is a proposed measurement format. It does not establish that four decisions capture every useful action in the future study. Changing the study question, cap, paid-fee policy or accepted real-provider evidence requires a separate decision. No practice flag enables a formal run, paid inference, project knowledge or deployment.
