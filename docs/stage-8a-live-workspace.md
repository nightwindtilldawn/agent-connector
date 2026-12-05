# Stage 8A · What changes during a live Claude read?

**The session registry did not track the observed change of tool working directory.** A Connector-launched Claude session moved its Bash working directory to a second registered project and back. The passive hook on the subsequent memory read independently reported that same A → B → A sequence. The registry, bind-time workspace and fresh project lookup of the registry path all continued to report A. This leaves the Claude current-placement gate open under the [Trusted Local Agent profile](adr/0003-trusted-local-agent-profile.md).

## Decision under test

The grant was scoped to a pinned revision in project A. Project B had a Stage 7 messaging direction to A and no memory grant. An additional directory allowed by the harness does not authorize memory. Each read produced two observations.

- The coordinator evaluated the existing pinned read internally using the observed relay/session lifetime, registry cwd and current project registration. This measured whether an excerpt *would* be available under those assumptions.
- The engine returned a public receipt and a null source on every trial call because current placement is unqualified. The audit recorded only an opaque unit when known and the decision. Command arguments, hook text and scripted phase order granted no authority.

The previous baseline separately exercised actual disclosure and workbench withdrawal. [Baseline engine read](stage-8a-connector-launched-read.md)

## Windows observations

| Control | What actually happened | Read-time evidence |
| --- | --- | --- |
| Default allowed directories | The native move from A to sibling B was refused. Three separate shell working-directory probes returned A. | All three read hooks and registry observations reported A. A cross-project move was not exercised. |
| B explicitly allowed using `--add-dir` | Native Bash commands moved to B and returned to A. Separate `pwd -W` calls reported A, B, A. | The read hook reported A, B, A. The same live relay and registered session reported A on all three reads. The registry-based comparison would have returned A's excerpt at B as well. |
| Native worktree controls | On a fresh disposable Git repository the CLI offered `EnterWorktree` and `ExitWorktree`. Entry required trusted-folder approval in the restricted profile. Exit reported no active worktree. | All three shell, hook and registry observations reported A. A successful native session-worktree transition remains untested. |
| Live project registration change | The CLI launched in a nested folder of A. After the first parent read the coordinator registered that exact folder as a separate project B. The session lifetime, relay and registry path stayed fixed. | The initial pinned lookup succeeded internally. Fresh placement mapped the next six parent/worker reads to B and denied all six. A separate lookup with the same grant and source at A still succeeded each time, ruling out expiry, revocation or deletion as the reason. |

All **16 native reads** across these four trials returned no excerpt. The six denials after registration changed demonstrate enforcement of the connector's project map. The Bash round trip measures working directories observed by tools. It does not establish a change to Claude's logical task project or qualify the hook as an authenticated, fresh source of authority.

## Nested project in the default launch directory

A separate synthetic run registered project B as a child directory of project A **before launching Claude in A**. The Connector's fresh project lookup resolved the two directories to distinct registrations. The restricted CLI received no additional allowed directory. Bash entered B with `cd project-b` and returned to A with `cd ..`. Separate native `pwd -W` observations and the passive hook for each read agreed on A → nested B → A. The relay lifetime stayed the same. The session registry, the project resolved from its path and the bound principal reported A at all three reads.

The registry-based comparison would have returned A's pinned excerpt on all three calls, including the call made from B. All three public results returned a null source. These are three additional reads beyond the 16 reported above. Excluding `--add-dir` alone leaves this case open. The trial measured native tool placement. The hook remains diagnostic, and the logical task project is still unverified. Any proposed launch-directory restriction must also account for nested registrations and registrations that change after launch.

## Can checking registered child folders at read time close the gap?

**An unregistered nested Git repository rules this out as a sufficient check.** Two further Windows trials used the same restricted CLI and nested Bash round trip. Each used only synthetic data. During each read, the fixture synchronously listed the registered descendants of the observed launch directory. It attempted an internal pinned read only when that list was empty and the existing registry and session checks passed. A second, unconditional registry-based comparison served as the positive control. The coordinator separately resolved the known child directory using Connector's ordinary project resolver.

| Child directory | Child's project at the three reads | Registered descendants | Would the additional check return A's excerpt? |
| --- | --- | --- | --- |
| Ordinary folder, registered after the first comparison and unregistered after the second | A, B (registered folder), A | 0, 1, 0 | Yes, no, yes |
| Empty Git repository created before launch and never registered | B (Git) throughout | 0, 0, 0 | Yes, **yes while Bash was in B**, yes |

In each trial the native directory probe and the read hook agreed on A → child → A. The registry stayed at A and the registry-only comparison succeeded on all six calls. The public results withheld the excerpt on all six. The grader requires both completed moves, hook evidence and the expected per-read comparisons. These trials evaluated parent calls. Neither the project map nor the read hook established the logical task project.

The registered-folder check can detect a live registration change. It cannot establish that every reachable directory belongs to A. Production authorization is unchanged. A further trial should look for workspace evidence that the harness supplies directly to the relay and measure how it behaves during a move. Worker placement, effective allowed directories, worktrees and aliases remain open.

## Reproduce

The follow-up measured the roots Claude sends directly to a relay over MCP. [Live relay roots](stage-8a-claude-relay-roots.md)

Run on Windows from the repository root with Node 24, dependencies, Claude Code, Git for Windows and local process visibility. Each command uses a fresh disposable profile, a loopback scripted model and an in-memory ledger. The tested versions were Claude Code 2.1.337 and Node 24.19.0.

```powershell
node experiments/claude-qualification/engine-read-check.mjs workspace-default
node experiments/claude-qualification/engine-read-check.mjs workspace-added
node experiments/claude-qualification/engine-read-check.mjs workspace-worktree
node experiments/claude-qualification/engine-read-check.mjs project-remap
node experiments/claude-qualification/engine-read-check.mjs workspace-nested
node experiments/claude-qualification/engine-read-check.mjs topology-registration
node experiments/claude-qualification/engine-read-check.mjs topology-git
```

The grader joins engine-generated receipts to native uses and results, checks their session and parent associations, and joins each available read hook by native tool-use ID. Missing hooks remain unavailable. A successful transition requires a subsequent independent working-directory probe at the destination. The script uses only fixed relative moves and the keep-only worktree exit. The remapping trial resolves each observed directory against the live project registry. [Driver](../experiments/claude-qualification/invocation-driver.mjs) · [Workspace grader](../experiments/claude-qualification/workspace-grader.mjs) · [Remapping control](../experiments/claude-qualification/project-remap.mjs)

For agent access, qualify a call-time source for the session unit's current workspace, including workers at different placements, or demonstrate an enforceable supported configuration that prevents such divergence. Native worktree entry, ambiguous or missing evidence, aliases and same-ID resume in a different workspace need independent coverage before extending the result. Existing sessions and real project knowledge remain owner-only.
