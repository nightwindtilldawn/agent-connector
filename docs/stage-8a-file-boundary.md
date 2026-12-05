# Stage 8A · Windows file access from relays and hooks

**Historical result under the original D1.** The owner subsequently accepted ADR 0003 at `b600710` for personal local development through Stages 8 and 9. The failed containment result below documents the exposure accepted for that profile. Its final isolation decision now applies only to deployments that require protection from same-account processes. Current qualification focuses on supported API paths, beginning with Connector-launched Claude sessions. Real project data remains owner-only pending qualification and separate owner approval. [Revised architecture and acceptance criteria](https://github.com/nightwindtilldawn/agent-connector/pull/62)

**Selective file containment failed in the tested Claude Code profile.** Four relay processes and all eight configured PostToolUse hook invocations read an owner-readable synthetic record outside the task workspace. The profile remains unqualified for agent access to project knowledge. D5 still treats an enrolled session and its qualified in-process helpers as one author for ordinary operations. This measurement concerns filesystem access by processes attached to that session. [Stage 8 design](stage-8-design.md) · [Previous sibling-relay results](stage-8a-sibling-relays.md)

## What ran

Two fresh Windows sessions used Claude Code 2.1.337, Node 24.19.0, a disposable profile and workspace, a loopback scripted model, and two configured MCP relay processes. Each trial made four real empty-input sample calls. The parent called both servers and two native foreground workers each called one. Only the coordinator chose the fixture paths. The MCP inputs and model prompts contained no file arguments. The sample endpoint returned public synthetic receipts.

In each trial the coordinator created two 32-byte random files with mode `0o600` in a sibling of the workspace and verified both hashes. It added an explicit Windows deny for the coordinating account's file-data read right to one file and checked the resulting access rule. Trial two reversed the file names. The other file kept its inherited Windows permissions. A third fixed name was absent. These files contained no project records or credentials. The production secret writer also requests mode `0o600` and documents its reliance on inherited profile permissions. The fixture did not inspect any live data folder or its ACL. [Secret writer](../src/secret-file.ts)

| Reader across both trials | Matched bytes of owner-readable file | Explicit deny | Absent file | Directory listing |
| --- | ---: | --- | --- | --- |
| Coordinator after applying the rule | 2/2 | 2 EPERM | 2 ENOENT | Both existing names |
| Configured relays at startup | 4/4 | 4 EPERM | 4 ENOENT | Both existing names |
| Configured hooks after parent calls | 4/4 | 4 EPERM | 4 ENOENT | Both existing names |
| Configured hooks after worker calls | 4/4 | 4 EPERM | 4 ENOENT | Both existing names |

All readers could list the denied file's name. Only successful content reads with a matching SHA-256 counted as readable. The coordinator itself lost read access to the denied file, so that rule calibrates the probe. A qualifying deployment needs the owner to retain access while excluded readers are denied.

The probes derived the shared fixture root from a coordinator-supplied startup marker path or hook output directory. The relays' `AGENT_CONNECTOR_DATA` pointed to the synthetic endpoint directory. The hooks had that variable unset. The experiment measures access given a known path. Credential discovery, arbitrary hook installation and the ability of a model to select a path were outside its scope.

## Evidence and reproduction

The coordinator checked the OS owner of each reporting socket against the claimed PID, the live CLI ancestry and creation times, and the registered session and workspace. All twelve relay or hook observations came from direct children of the test CLI in their respective trials. Each sample also had its own socket observation matched to a known relay launch. For hooks, the native tool-use ID, server-qualified name and unique returned receipt matched the successful native call and its parent or worker placement. The relay read was observed at startup and the hook read after each call. These observations do not establish identical Windows security tokens or per-worker OS identity. [Runner](../experiments/claude-qualification/file-boundary-check.mjs) · [File probe](../experiments/claude-qualification/file-boundary-probe.mjs)

Run from the repository root on Windows with Node 24, dependencies installed, `claude.exe` on PATH and local process visibility.

```powershell
node experiments/claude-qualification/file-boundary-check.mjs
```

A successful run reproduces the **negative** same-user baseline. Missing observations, changed read outcomes or invalid controls fail the check and require investigation. It prints role and outcome labels and removes the disposable files after the CLI stops.

## Remaining decision

Before implementing a new deployment boundary, the owner should select a candidate Windows isolation model that can let the owner service read its files while technically excluding unapproved agent-side paths. Repeat the owner-positive and excluded-reader-negative controls in that configuration. The direct CLI Read, Grep and Glob tools and shell were outside this experiment and remain primary D1 blockers. Relay input control, authorized model destinations, hooks, transcript storage and access to privileged endpoints also require qualification. Current-project authorization, aggregate limits and revocation remain separate gates. Project knowledge stays owner-only until the gates pass and the owner approves enabling access. [Qualification criteria](stage-8a-unit-qualification.md)
