# Stage 8A · Can a tool call be bound to one session unit?

**Historical qualification record.** The measurements and gate descriptions below use the D1 in effect when these trials ran. The owner subsequently accepted same-account exposure for personal local development. Current qualification follows the [revised Stage 8 criteria](stage-8-design.md#6-acceptance-evidence). Agent access still requires independent live binding, scoped authorization and separate owner approval.

**Status: unqualified.** The process comparison distinguished all three controlled Claude launches in the same workspace. This is evidence for one required identity check. The adapter still lacks evidence of exclusive access to the relay, enforced worker-mode exclusions, current workspace authorization and D1 containment. Project knowledge remains owner-only. [D5 and acceptance criteria](stage-8-design.md#6-acceptance-evidence)

## Actual calls through a shared fixture endpoint

Run `node experiments/claude-qualification/unit-check.mjs` on Windows with Node 24, installed dependencies, local process visibility and `claude.exe` on PATH. The runner starts two real Claude instances side by side in a disposable workspace. Each uses a separate profile, the scripted loopback model from PR #58, and the same synthetic endpoint and fixture credential. After both instances stop, the runner starts a third with the first session ID and workspace in a fresh profile.

The coordinator chooses A before sending any prompts. Its controlled relay writes a startup PID marker. The coordinator separately checks that relay's OS-reported direct parent, executable path and the creation times of both processes. It freezes the reference before the first call. This bootstrap assumes a trusted fixture launcher and private test setup. It does not demonstrate production credential isolation.

On each call the endpoint identifies the socket owner, walks its ancestry, validates the harness registry and compares the observed session, workspace and process lifetimes with the frozen reference. Request metadata, model arguments, response order and individual worker identity play no part in the comparison. Every completed sample returns an opaque fixture receipt, including nonmatches. Afterward the coordinator matches each receipt to its native SDK result, tool use and parent association to check the comparison independently. No knowledge grant is issued or exercised. [Runner](../experiments/claude-qualification/unit-check.mjs) · [OS observation](../experiments/claude-qualification/observe-peer.mjs) · [Receipt grader](../experiments/claude-qualification/invocation-grader.mjs)

| Launch | Native calls per trial | Comparison with the original A reference in each of two Windows trials |
| --- | --- | --- |
| A, the designated live session | 5 top-level and 2 foreground subordinate | 7 matches |
| B, concurrently in the same workspace | 5 top-level and 2 foreground subordinate | 7 nonmatches |
| Fresh launch with A's session ID and workspace | 5 top-level and 2 foreground subordinate | 7 nonmatches |

On Claude Code 2.1.337 and Node 24.19.0 the fixture implementer and the integration lead each observed 21/21 expected comparisons. They recorded 15 and 17 cross-session pairs of overlapping sample handlers, respectively. Fresh OS comparisons took 582–1,046 ms and 576–956 ms per call. These are instrumented timings from one host. In each trial the coordinator also withheld its candidate list for a comparison on one held A socket. The result was unavailable. Restoring the list and observing the same socket again produced a match against the original reference. That extra observation can lengthen overlap and is excluded from the per-call timing.

## Evidence still required

The [sibling-relay follow-up](stage-8a-sibling-relays.md) tested the relay discriminator on actual tool calls under one harness. It also traced synthetic results into native Agent handoffs, the loopback model, a configured hook and local transcripts. Exclusive control of the selected relay remains open.

For eventual admission, a failed observation or incomplete candidate inventory makes that call unavailable. A fully observed structure outside the unit (including a different relay, an indirect descendant, or no authorized harness in a complete ancestry) is a nonmatch. Withholding all candidates in this fixture tests a missing inventory. It supplies no evidence about an actual OS or registry outage. The fixture's generic observation failure cannot distinguish every cause; qualifying that distinction is still required.

| Gate | Evidence available and next test |
| --- | --- |
| Exclusive membership and excluded modes | The fixture distinguishes different sending processes. It cannot establish who can drive the **same** relay or where its output can go. On a candidate deployment, identify the supported harness or OS control for exclusive channel ownership and permitted recipients. Exercise the actual launch or attachment paths for separately hosted, background, team, nested, remote and differently scoped workers. A disabled option in this fixture or an instruction to a worker earns no pass. If a mode cannot be technically excluded, leave the configuration unqualified. |
| Continuity | Same-ID restart in the same workspace broke the comparison. The [sibling-relay follow-up](stage-8a-sibling-relays.md) distinguished the two configured relays on actual calls. Relay replacement under a live harness, concurrent attachment, forwarding, PID reuse and in-process `/clear` remain open. Candidate-list withholding is one unavailable-evidence case. It does not exercise deployment registry failures or withdrawal of a real grant. |
| Workspace, sources and D1 | A fresh read of the launch registry still describes launch placement. Demonstrate live workspace changes, pinned source and destination checks, and denied shell/file/process access to credentials, owner APIs and storage across every participating path using synthetic canaries on the intended deployment. |
| Accounting, revocation and authority | The fixture has no memory authorizer. Demonstrate aggregate unit/project limits under concurrency, idempotent retries, and denial after revocation or expiry at disclosure or commit across live calls, queued verification, handles and derived views. Exercise independent-review exclusion, fixed-verifier authority, owner-only actions and unchanged Stage 7 participation. |

Use the existing resolver, grant and durable-denial lifecycle, placement, transactional limits and audit infrastructure as described in the [implementation preparation](stage-8-design.md#4-reuse-and-new-responsibilities). The released Claude messaging resolver performs a different recheck. Keep its assurance level separate from these fixture measurements. D4's two-harness handoff and pilot remain pending. The owner must separately approve enabling access after the applicable gates pass.
