# M0 evidence and unresolved questions

13 December 2026 · [Research matrix](README.md) · [Design and roadmap](architecture.md)

## What was checked

| Class | Evidence | Bound on the conclusion |
|---|---|---|
| Documented | The matrix links to Meta's Windows, subscription, privacy and SDK 1.4 guides and generated method and notification references. | Documentation is a design input. A feature in the reference may be unavailable, experimental or gated in a particular Windows build. |
| Locally inspected | Source links refer to the public research baseline `c9ce9198e247dd67fc93b1195db24f71851fad9f`. | Static inspection only. No production state or session data was used. |
| Local availability | No preinstalled Muse CLI or SDK was detected in the M0 test context. | No conclusion about other environments. |
| Locally simulated | Windows, Node v24.19.0, [offline.mjs](offline.mjs), SHA-256 `8082f2244f4cde4672d7372e992cf5c3fbea88c98c4a50864d3589af5a553b8a` for the tested copy. | Standalone model of selected decisions. No MSP parser, actual SDK, Connector service, model or account involved. |
| Independent review | Claude Code approved the original research and architecture. | That review did not approve native execution, publication of private evidence or a merge. [M1-A](../../experiments/muse-qualification/README.md) records the subsequent offline scope. |

## Reproduction and results

The harness ran in a new temporary directory with an empty synthetic workspace and a separate `test-state` directory. The only copied input was the standalone fixture. It imports Node built-ins, uses no networking, spawns no children and never looks up accounts. The process was launched with a cleared environment, temporary home and state paths, and Node filesystem permissions restricted to the test root. The fixture wrote one synthetic checkpoint. No Muse binary, CLI login, profile, credential store, production session, project files, real database or server was opened by the experiment.

Run the following from the research worktree with PowerShell 7 and Node 24 to reproduce the synthetic checks. The fresh directory is disposable. No setup or package installation is needed.

```powershell
$ErrorActionPreference = 'Stop'
$root = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ("muse-m0-" + [guid]::NewGuid()))
Copy-Item -LiteralPath docs/muse-code/offline.mjs -Destination $root.FullName
$start = [System.Diagnostics.ProcessStartInfo]::new()
$start.FileName = (Get-Command node.exe).Source
$start.WorkingDirectory = $root.FullName
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.Environment.Clear()
$start.Environment['SystemRoot'] = $env:SystemRoot
foreach($name in 'HOME','USERPROFILE','TEMP','TMP','APPDATA','LOCALAPPDATA','XDG_CONFIG_HOME','XDG_DATA_HOME') { $start.Environment[$name] = $root.FullName }
$start.Arguments = '--permission --allow-fs-read=. --allow-fs-write=. offline.mjs'
$p = [System.Diagnostics.Process]::Start($start)
$p.WaitForExit()
Get-ChildItem -LiteralPath $root.FullName -Recurse -Name
Get-FileHash -LiteralPath (Join-Path $root.FullName 'offline.mjs') | Select-Object Hash
if ($p.ExitCode -ne 0) { throw 'Offline checks failed' }
```

| Check | Observed result | Remaining uncertainty |
|---|---|---|
| Admission, stop and projection | Passed. Acknowledgement alone did not count as start or stop. Wrong turn and child terminal were ignored. Full text superseded deltas, an older revision was ignored and an empty todo snapshot cleared the list. All 12 saved checkpoints plus their supplied suffixes matched the complete projection. | The model uses simplified, ordered observations for a single text item, with a simulated turn association. It does not prove wire conformance, gap recovery, delivery receipt semantics or crash-safe writes. |
| Ambiguous caller | Passed. Given shared server evidence, two different synthetic actors were indistinguishable. Six cases failed eligibility as intended, covering native origin, child, unknown owner, old relay generation, missing actor and child actor. | This is a conditional counterexample. It does not establish whether Muse shares a relay. The positive control assumes an independently established actor. |
| Quota and billing | Passed. Preserved separate reset times and a weekly reading of 102%. Missing data stayed unknown. Five insufficient proofs across four policy labels were denied, along with unknown privacy. A synthetic included-route control passed. | The exercise models one conservative Muse subset and deliberately ignores mode as a source of proof. It does not execute Connector billing code, validate the meter or establish a real route. |

### Isolation is distinct from containment

Temporary homes, an empty repository, a clean environment and a Node permission flag reduce accidental state sharing. They do not constrain every same-user process, inherited OS authority, system service, network route, keychain, symlink or filesystem alias. The current experiment used no external executable besides Node itself. A future Muse host and all its children need a separate OS-level boundary.

For M1 prefer a disposable Windows VM with no user profile mounts, shared folders, real credentials or production endpoints. Use an unprivileged test account, OS-enforced outbound denial, a disposable filesystem and a separate Connector data root. Keep only synthetic resources and a reviewed offline package inside it. Use fresh workspace, HOME, USERPROFILE, AppData, XDG config/data and temp paths. Verify the actual directories reported and touched. Disable extensions, telemetry, web access, feedback and contributor participation. Treat the [Muse sandbox](https://dev.meta.ai/docs/muse-code/permissions) and Windows job lifetime controls as additional layers. A process supervisor cannot establish file or network confinement. Fail closed on an unexpected prompt, path, network attempt, sandbox failure or surviving descendant. Do not elevate or authenticate as a workaround.

## Evidence required to change a decision

| Open question | Smallest useful follow-up and success criterion |
|---|---|
| Does this host work offline on Windows? | After separate install approval, record hashes and versions of CLI, SDK and stable schema. Check help, schema export, initialization, shutdown, actual home and sandbox availability without a prompt, login or remote call. Diff unknown capabilities before use. |
| Can native metadata be read safely? | Compare two synthetic workspaces and profiles, including a lease held elsewhere. Confirm exact filtering, redaction, no trust changes, no writes to existing sessions and no hidden transcript loads. A locked session must stay locked. |
| What survives restart? | Test durable and ephemeral state separately. Compare uninterrupted and resumed projections, duplicate admission, cursor loss, approval reissue and nested roster recovery. Explicitly check that no grant or unanswered card survives unvalidated. |
| Which incoming deliveries are observable? | With a simulated host first, test acknowledgement loss, immediate launch failure, queued reclaim, cancel races and stale messages. Require proof of the exact committed input and reconcile an uncertain handoff without automatic resend. |
| Is a trustworthy outbound path possible? | Use a harmless synthetic MCP recorder in the isolated environment only. Compare parent, nested child, parallel and resumed calls. Establish an independent actor-to-request link before effects or prove exclusive root access. If indistinguishable, disable agent tools. |
| Can model steps and costs be bounded? | Obtain an explicit provider contract for the credential route under `serve`, coverage of retries and auxiliary work, fallback and step enforcement. For paid modes require per-operation meter evidence and an enforceable ceiling for Strict. A usage delta or a single successful trial cannot prove future behavior. |
| Is privacy effective before any request? | Confirm documented controls apply to the pinned host, including fresh and preexisting disposable settings, managed policy and child behavior. Verify effective off status without submitting content. Otherwise keep hosted use blocked. |

Any authenticated account check, purchase or hosted validation needs separate approval and a defined cost and data boundary. No such step, deployment or merge was attempted. Existing provider regression suites belong to a future implementation candidate. M0 changes only these research documents and the standalone fixture.
